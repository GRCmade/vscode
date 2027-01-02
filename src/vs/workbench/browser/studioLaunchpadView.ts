/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { LaunchpadTransfers, type ControlTransfer, type ProjectTransfer } from './studioLaunchpadTransfers.js';
import { downloadScope, LaunchpadPreviewTransfers } from './studioPreviewTransfers.js';
import { addDisposableListener } from '../../base/browser/dom.js';
import { mainWindow } from '../../base/browser/window.js';
import { generateUuid } from '../../base/common/uuid.js';
import { URI } from '../../base/common/uri.js';
import { RunOnceScheduler } from '../../base/common/async.js';
import { Disposable, IDisposable, toDisposable } from '../../base/common/lifecycle.js';
import { isMacintosh } from '../../base/common/platform.js';
import { CommandsRegistry, type ICommandService } from '../../platform/commands/common/commands.js';
import { createDecorator } from '../../platform/instantiation/common/instantiation.js';
import type { INotificationService } from '../../platform/notification/common/notification.js';
import { StorageScope, StorageTarget } from '../../platform/storage/common/storage.js';
import type { IQuickInputService } from '../../platform/quickinput/common/quickInput.js';
import { STEAMHARNESS_ICON_DATA_URI } from '../common/studioBranding.js';
import { glyph, LaunchpadProject, openProjectLabel, picture } from './studioLaunchpadCards.js';
import { noticeMark } from './studioNotificationArtwork.js';
import { LaunchpadNotifications } from './studioLaunchpadNotifications.js';
import type { NoticeCategory, NoticeDestination, StudioNotice, StudioNotificationInbox } from './studioNotificationInbox.js';
import { LaunchpadHome } from './studioLaunchpadHome.js';
import { LaunchpadLibrary, LibraryActions, LibraryProjectCategory } from './studioLaunchpadLibrary.js';
import { LaunchpadEntryWorkbench } from './studioLaunchpadBotChats.js';
import { workbenchEntries } from './studioLaunchpadWorkbenchCatalogue.js';
import type { BotChatActions } from './studioLaunchpadBotChatFrame.js';
import { button, element, icon, LaunchpadLabel, LaunchpadOption, LaunchpadPicker, LaunchpadSearch } from './studioLaunchpadPicker.js';
import type { LaunchpadChatTarget } from './studioLaunchpadChat.js';
import { avatar, LaunchpadAccount, LaunchpadInbox, LaunchpadProfile, ProfileActions } from './studioLaunchpadProfile.js';
import { LaunchpadStore, StoreActions } from './studioLaunchpadStore.js';
import { StudioLaunchpadStoreFrame } from './studioLaunchpadStoreFrame.js';
import { StudioLaunchpadUpdate, type LaunchpadVersion } from './studioLaunchpadUpdate.js';
import { StudioAccountUsage } from './studioAccountUsage.js';
import { projectAvatarSource } from './studioProjectDetails.js';
import { IWorkbenchLayoutService, Parts } from '../services/layout/browser/layoutService.js';
import type { LibraryAppearance } from './studioPublishedProjects.js';

/** Launchpad windows receive the workbench's webview hosts from the Studio contribution. */
export const IStudioLaunchpadWebviews = createDecorator<IStudioLaunchpadWebviews>('studioLaunchpadWebviews');
export interface IStudioLaunchpadWebviews extends Pick<BotChatActions, 'webviews' | 'views'> {
	readonly _serviceBrand: undefined;
}

/** Leave pre-existing inert parts alone and restore only parts claimed by this launchpad. */
export function suspendLaunchpadParts(layout: IWorkbenchLayoutService, keepTitlebar: boolean): IDisposable {
	const ids = [Parts.BANNER_PART, Parts.ACTIVITYBAR_PART, Parts.SIDEBAR_PART, Parts.EDITOR_PART,
		Parts.PANEL_PART, Parts.AUXILIARYBAR_PART, Parts.CHAT_PART, Parts.STATUSBAR_PART];
	if (!keepTitlebar) { ids.push(Parts.TITLEBAR_PART); }
	const parts = ids.map(id => layout.getContainer(mainWindow, id)).filter((part): part is HTMLElement => !!part && !part.inert);
	for (const part of parts) { part.inert = true; }
	return toDisposable(() => {
		for (const part of parts) { part.inert = false; }
	});
}

export type { LaunchpadProject, LaunchpadAccount, LaunchpadInbox };
export interface LaunchpadToolbar {
	key?: string;
	avatar?: Pick<LaunchpadAccount, 'name' | 'avatarUrl'>;
	unread: boolean;
}
export interface LaunchpadState {
	windows: LaunchpadProject[]; recent: LaunchpadProject[]; platform: boolean; canCreate: boolean;
	builtinProjects?: LaunchpadProject[];
	account?: LaunchpadAccount; inbox?: LaunchpadInbox; notificationUnread: boolean;
	libraryCategory?: LibraryProjectCategory;
	libraryLoading?: boolean;
	libraryPreview?: boolean;
	workbenchScope?: string;
	workbenchPending?: boolean;
	collaborationPending?: boolean;
	libraryAppearance?: LibraryAppearance;
	toolbar?: LaunchpadToolbar;
}
interface LaunchpadActions extends Omit<LibraryActions, 'importProjects'>, StoreActions {
	controlTransfer?: ControlTransfer;
	botChats?: BotChatActions;
	rememberRemoteProjects?(owner: string, projects: LaunchpadProject[]): void;
	pickFolders(): Promise<URI[] | undefined>;
	addFolders(folders: URI[]): void;
	importLink(value: string): void;
	open(): void; workspace(): void; settings(): void;
	profile?: ProfileActions;
	center?: StudioNotificationInbox;
	openAssistant?(uri: URI, workspace: boolean, entry: { assistantNotice: string; conversationId: string }): Promise<boolean>;
}
const assistantProjectId = 'a3aca697-b086-459b-84e4-d357ad2d9fb2';
const homeSeenKey = 'studio.launchpad.homeSeen';
const lastPageKey = 'studio.launchpad.lastPage';
type Tab = 'home' | 'store' | 'library' | 'downloads' | 'community' | 'profile' | 'workbench' | 'notifications';

export class StudioLaunchpadView extends Disposable {
	readonly element = element('div', 'studio-launchpad');
	private readonly drop = element('div', 'lp-project-drop');
	private readonly tabs = element('nav', 'lp-tabs');
	private readonly tabButtons = new Map<Tab, HTMLButtonElement>();
	private readonly panels = element('main', 'lp-panels');
	private readonly commandCenter: HTMLButtonElement;
	private readonly settingsButton: HTMLButtonElement;
	private readonly accountUsage: StudioAccountUsage;
	private readonly accountName = element('span', 'lp-account-name');
	private readonly sidebar = element('aside', 'lp-sidebar');
	private readonly toggle: HTMLButtonElement;
	private readonly pageButton: HTMLButtonElement;
	private readonly pageName = element('span');
	private readonly back: HTMLButtonElement;
	private readonly detailPath = element('span', 'lp-detail-path');
	private readonly indexHost = element('div', 'lp-index-host');
	private workbenchDetails = false;
	private navigationPath = '';
	private readonly compact = mainWindow.matchMedia('(max-width: 820px)');
	private readonly shade = element('div', 'lp-drawer-shade');
	private avatarFace?: { key?: string; initial: string; src?: string };
	private readonly latestNotice: HTMLButtonElement;
	private readonly noticeContent = element('span');
	private latestItem?: StudioNotice;
	private readonly bell: HTMLButtonElement;
	private readonly center?: LaunchpadNotifications;
	private readonly total = element('span', 'lp-bell-count');
	private readonly badges = new Map<NoticeCategory, HTMLButtonElement>();
	private readonly sourceButton: HTMLButtonElement;
	private previousTab: Tab = 'home';
	private collapsed = false;
	private readonly picker: LaunchpadPicker;
	private readonly search: LaunchpadSearch;
	private readonly store: LaunchpadStore;
	private readonly storePage = element('div', 'lp-store-page');
	private readonly library: LaunchpadLibrary;
	private readonly downloads: LaunchpadTransfers;
	private readonly previewTransfers: LaunchpadPreviewTransfers;
	private readonly home: LaunchpadHome;
	private readonly brand: HTMLButtonElement;
	private readonly workbench?: LaunchpadEntryWorkbench;
	private readonly profile?: LaunchpadProfile;
	private readonly t: LaunchpadLabel;
	private active: Tab = 'library';
	private state?: LaunchpadState;
	private remoteProjects: LaunchpadProject[] = [];
	private remotePending = false;
	private remoteRevision = 0;
	private readonly membershipRefresh = this._register(new RunOnceScheduler(() => this.library.refreshWorkbench(), 0));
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
		const brand = this.brand = button('', '', () => this.select('home'), 'lp-brand'), wordmark = element('span', 'lp-wordmark');
		wordmark.append(element('strong', '', 'SteamHarness'), ' Studio'); brand.append(picture(STEAMHARNESS_ICON_DATA_URI), wordmark);
		const tool = (name: string, glyph: string, run: () => void) => { const b = button('', glyph, run, 'lp-tool'); b.title = name; b.setAttribute('aria-label', name); return b; };
		brand.id = 'lp-tab-home';
		brand.setAttribute('aria-controls', 'lp-page-home');
		brand.title = t('Home', '首页');
		brand.setAttribute('aria-label', 'SteamHarness Studio · ' + brand.title);
		this.toggle = tool(t('Toggle sidebar', '切换侧栏'), 'layout-sidebar-left', () => this.setCollapsed(!this.collapsed));
		this.sidebar.id = 'lp-sidebar';
		this.toggle.setAttribute('aria-controls', this.sidebar.id);
		const controls = element('div', 'lp-window-controls');
		controls.append(this.toggle);
		const location = element('nav', 'lp-location');
		location.ariaLabel = t('Current location', '当前位置');
		this.back = button('', 'arrow-left', () => this.goBack(), 'lp-back-home');
		this.pageButton = button('', 'layout', () => {
			if (this.active === 'workbench' || this.workbenchDetails) { this.workbench?.showHome(); }
			else if (this.active === 'store' && this.storeDetail) { this.goBack(); }
			else { this.select(this.active); }
		}, 'lp-current-page');
		this.pageButton.append(this.pageName);
		location.append(this.back, this.pageButton, this.detailPath);
		chrome.append(controls, location);
		const searchLabel = t('Search projects, history and commands', '搜索项目、历史记录和命令');
		this.commandCenter = button('', 'search', () => this.search.show(false), 'lp-command-center');
		this.commandCenter.classList.add('lp-tool');
		this.commandCenter.title = searchLabel;
		this.commandCenter.setAttribute('aria-label', searchLabel);
		this.commandCenter.setAttribute('aria-haspopup', 'listbox');
		this.commandCenter.setAttribute('aria-expanded', 'false');
		this.search = this._register(new LaunchpadSearch(t, quickInput, this.commandCenter, (commands, query, hits) => {
			if (commands) {
				return [...this.fileOptions(), ...(this.workbench ? [{ label: this.workbench.addLabel, glyph: 'add', run: () => this.workbench?.showAdd() }] : []),
					...(this.state?.platform && this.profile ? [{ label: t('View recent chats', '查看最近会话'), glyph: 'comment', run: () => this.showSocial('activity') }] : [])];
			}
			const workbench = this.workbench?.searchOptions(query, hits);
			const library = [...(this.state?.recent ?? []), ...this.remoteProjects].filter(p =>
				!workbenchEntries(p).some(entry => this.workbench?.isJoined(p, entry)));
			const actions = query ? [] : [...workbench?.actions ?? [], this.fileOptions()[0]];
			return [...actions, ...workbench?.options ?? [], ...library.map(p => ({ id: p.uri, label: p.name, glyph: glyph(p),
				section: t('Recently opened projects', '最近打开的项目'), avatarUrl: projectAvatarSource(p.avatarUrl, p.projectType),
				description: p.path, run: () => this.select('library', p.uri) }))];
		}, query => this.workbench?.searchMessages(query) ?? Promise.resolve([])));
		if (actions.center) { this.center = this._register(new LaunchpadNotifications(t, actions.center, (notice, destination) => this.openNotification(notice, destination), actions.contextMenu)); }
		this.bell = tool(t('Studio notifications', 'Studio 通知'), 'bell', () => this.showNotifications());
		this.bell.id = 'lp-tab-notifications';
		this.bell.setAttribute('aria-controls', 'lp-page-notifications');
		this.bell.hidden = !this.center;
		this.total.hidden = true;
		this.bell.append(this.total);
		this.sourceButton = button(t('Notifications', '通知'), 'mail', () => this.showNotifications(this.source()), 'lp-source-notifications');
		this.sourceButton.hidden = true;
		location.append(this.sourceButton);
		this.settingsButton = button('', '', actions.settings, 'lp-account');
		this.settingsButton.title = this.settingsButton.ariaLabel = t('Account and settings', '账号与设置');
		this.accountUsage = this._register(new StudioAccountUsage(this.settingsButton, commands, language));
		const utilities = element('div', 'lp-utilities');
		utilities.append(this.commandCenter, this.bell);
		this.tabs.setAttribute('aria-label', t('Launchpad navigation', '启动台导航'));
		const sidebarScroll = element('div', 'lp-sidebar-scroll lp-scroll');
		sidebarScroll.append(this.tabs);
		const importProjects = (fromLibrary?: () => void) => this.picker.importProject(!!this.state?.platform, actions.pickFolders, actions.addFolders,
			(value, remote) => remote ? void this.importRemoteProject(value, !!fromLibrary) : actions.importLink(value), fromLibrary);
		if (actions.botChats) {
			this.workbench = this._register(new LaunchpadEntryWorkbench(t, sidebarScroll, commands, this.picker, this.search, actions.contextMenu, {
				...actions.botChats,
				workspace: (project, entryId, conversationId) => project.remote ? this.runRemoteAction('studio.internalOpenRemoteLibraryProject', project)
					: actions.botChats!.workspace(project, entryId, conversationId),
			}, notifications, () => {
				if (this.active !== 'workbench') { this.select('workbench'); }
				else {
					this.rememberPage();
					if (this.compact.matches) { this.setCollapsed(true); }
				}
			}, uri => this.select('library', uri, !!uri), actions.reveal, actions.copyPath, () => this.membershipRefresh.schedule(), importProjects,
			async project => {
				const folder = project.managed && project.parentUri ? { ...project, kind: 'folder' as const, uri: project.parentUri, managed: undefined } : project;
				await actions.runDetailAction?.(folder, 'create-folder-bot');
			}));
			this._register(CommandsRegistry.registerCommand('studio.internalAddToWorkbench', (_accessor, owner: string | null, uri: string, reveal?: boolean) => {
				if (!this.state || this.state.libraryLoading || this.state.libraryPreview || (this.state.account?.workspaceOwner ?? null) !== owner ||
					typeof uri !== 'string' || !uri.startsWith('file:') && !this.remoteProjects.some(project => project.uri === uri)) { return false; }
				this.addProjects([uri], !!reveal && !this.element.hidden);
				return true;
			}));
			this._register(CommandsRegistry.registerCommand('studio.internalGetSignInFolder', () => {
				// Account settings cover the workbench while the user signs in.
				if (this.active === 'workbench' && this.state?.platform && !this.state.account?.hasAccount && !this.state.libraryLoading && !this.state.libraryPreview) {
					return this.workbench?.signInFolder();
				}
				return undefined;
			}));
			this._register(CommandsRegistry.registerCommand('studio.internalResumeSignInFolder', (_accessor, owner: string, uri: string) => {
				const account = this.state?.account;
				if (account?.signedIn && account.workspaceOwner === owner && account.scopeKey === owner && typeof uri === 'string' && uri.startsWith('file:///')) {
					// The account menu can arrive before its library. Queue against the new owner only.
					this.workbench?.addProjects([uri], this.active === 'workbench', 'signIn');
					if (this.element.hidden) { this.updateLibraryVisibility(); }
				}
			}));
			const { storage } = actions.botChats;
			this.active = storage.isNew(StorageScope.PROFILE) && !storage.getBoolean(homeSeenKey, StorageScope.PROFILE) ? 'home' : 'workbench';
		}
		for (const [id, name, glyph] of [
			['store', t('Store', '商店'), 'extensions'], ['library', t('Library', '仓库'), 'library'],
			['downloads', t('Downloads', '下载管理'), 'cloud-download'],
			['community', t('Community', '社区'), 'organization'], ['profile', t('Collaboration', '协作'), 'comment-discussion'],
		] as const) {
			if (id === 'profile' && !actions.profile) { continue; }
			const row = element('div', 'lp-tab-row');
			const b = button('', glyph, () => {
				if (id === 'library') { this.library.leaveUpdates(); }
				if (id === 'profile') { this.showSocial('activity'); return; }
				this.select(id);
			});
			b.id = `lp-tab-${id}`; b.dataset.tab = id; b.setAttribute('aria-controls', `lp-page-${id}`);
			b.title = name; b.ariaLabel = name;
			b.append(element('span', 'lp-tab-caption', name));
			this.tabButtons.set(id, b);
			row.append(b);
			if (this.center && (id === 'library' || id === 'profile' || id === 'store')) {
				const source = id === 'profile' ? 'collaboration' : id;
				const badge = button('', '', () => this.showNotifications(source), 'lp-notice-count');
				badge.hidden = true;
				badge.title = t(`${name} notifications`, `${name}通知`);
				this.badges.set(source, badge);
				row.append(badge);
			}
			this.tabs.append(row);
		}
		// Keep the status actionable without nesting buttons or changing the name of the destination.
		const statusAction = (id: 'library' | 'downloads', describe: (count: number) => string, open: () => void) => {
			const tab = this.tabButtons.get(id)!;
			const action = button('', '', open, 'lp-tab-status');
			const label = element('span');
			action.hidden = true;
			action.setAttribute('aria-controls', `lp-page-${id}`);
			action.append(label, icon('chevron-right'));
			tab.after(action);
			return (count: number) => {
				if (!count && action.ownerDocument.activeElement === action) { tab.focus({ preventScroll: true }); }
				action.hidden = !count;
				label.textContent = count ? describe(count) : '';
			};
		};
		const showDownloads = statusAction('downloads', count => t(count === 1 ? '1 download' : `${count} downloads`, `${count} 个下载任务`),
			() => { this.select('downloads'); this.downloads.showActive(); });
		const showUpdates = statusAction('library', count => t(count === 1 ? '1 project update' : `${count} project updates`, `${count} 个项目需要更新`), () => {
			this.select('library');
			this.library.showUpdates();
		});
		this.previewTransfers = this._register(new LaunchpadPreviewTransfers(p => this.projectTransfer(p, false), commands));
		this.downloads = this._register(new LaunchpadTransfers(t, (id, scope, action, source) => source === 'preview'
			? this.previewTransfers.control(id, scope, action)?.catch(error => notifications.error(error))
			: actions.controlTransfer?.(id, scope, action, source), showDownloads, () => this.select('store'), actions.botChats?.storage));
		const navigation = [...this.tabButtons.values()];
		if (this.workbench) { navigation.unshift(this.workbench.homeButton); }
		this.sidebar.addEventListener('keydown', e => {
			if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) { return; }
			const i = navigation.indexOf(this.sidebar.ownerDocument.activeElement as HTMLButtonElement);
			if (i < 0 || !['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) { return; }
			e.preventDefault();
			const next = navigation[e.key === 'Home' ? 0 : e.key === 'End' ? navigation.length - 1 : (i + (e.key === 'ArrowUp' ? -1 : 1) + navigation.length) % navigation.length];
			next.focus();
			next.click();
		});
		const startChat = () => {
			const target = this.assistant();
			if (!target || !this.workbench) { return; }
			this.select('workbench');
			this.workbench.joinAndReveal(target.project, target.entry);
		};
		this.home = new LaunchpadHome(t, startChat, actions.open, () => this.select('store'),
			() => this.workbench ? this.workbench.showHome() : this.select('library'), (scope, revision) => {
				void commands.executeCommand<boolean>('studio.internalClaimWelcomePack', scope, revision).then(claimed => {
					if (claimed && this.active === 'home' && this.state?.account?.signedIn && this.state.account.scopeKey === scope && !this.element.hidden) {
						startChat();
					}
				}, () => this.notifications.warn(t('Could not claim the welcome pack. Try again.', '新人套餐领取失败，请重试。')));
			});
		this.library = this._register(new LaunchpadLibrary(t, {
			...actions,
			storeUpdateCountChanged: showUpdates,
			storeUpdateAvailable: (project, version) => {
				if (actions.center?.scope !== this.state?.account?.workspaceOwner) { return; }
				void actions.center?.request({ kind: 'update', id: project.uri, title: project.name, version, uri: project.uri }).catch(() => undefined);
			},
			listView: actions.botChats?.storage.getBoolean('studio.launchpad.libraryListView', StorageScope.PROFILE),
			setListView: list => actions.botChats?.storage.store('studio.launchpad.libraryListView', list, StorageScope.PROFILE, StorageTarget.MACHINE),
			inWorkbench: project => workbenchEntries(project).some(entry => this.workbench?.isJoined(project, entry)),
			workbenchBoards: () => this.workbench?.boardStates(),
			workbenchActions: (project, target) => {
				const workbench = this.workbench;
				if (!workbench || !(project.remote || actions.botChats?.localUri(project))) { return []; }
				const entries = workbenchEntries(project).filter(entry => !target || entry.type === target.type && entry.entryId === target.entryId);
				if (!entries.length) { return []; }
				const owner = this.state?.account?.workspaceOwner;
				const action = (remove: boolean, options: typeof entries) => ({
					id: remove ? 'removeWorkbench' : 'workbench', glyph: remove ? 'close' : 'layout',
					get label() {
						if (remove) { return t('Remove from Workbench', '从工作台移除'); }
						return target ? workbench.actionLabel(project, options[0]) : t('Open in Workbench', '在工作台中打开');
					},
					open: (origin: HTMLElement) => {
						const run = (entry: typeof entries[number]) => {
							if (owner !== this.state?.account?.workspaceOwner || this.state?.libraryPreview || this.state?.libraryLoading) { return; }
							if (remove) { void workbench.remove(project, entry.type, entry.entryId); return; }
							this.select('workbench');
							workbench.joinAndReveal(project, entry);
						};
						if (options.length === 1) { run(options[0]); return; }
						this.search.show(false, {
							origin, placeholder: remove ? t('Choose an entry to remove', '选择要移除的入口') : t('Choose a project entry', '选择项目入口'),
							empty: t('No available entries', '暂无可用入口'),
							options: () => options.map(entry => ({
								id: entry.entryId, label: options.some(other => other !== entry && other.name === entry.name) ? `${entry.name} (${entry.entryId})` : entry.name,
								description: workbench.actionLabel(project, entry), glyph: workbench.entryGlyph(entry.type), run: () => run(entry),
							})),
						});
					},
				});
				const joined = entries.filter(entry => workbench.isJoined(project, entry));
				const primary = action(false, entries);
				if (target && target.entryId && entries[0].type !== 'folder') {
					const open = () => {
						if (owner !== this.state?.account?.workspaceOwner || this.state?.libraryPreview || this.state?.libraryLoading) { return; }
						this.select('workbench');
						workbench.openPreview(project, entries[0]);
					};
					return [primary, { id: 'previewEntry', label: t('Preview', '预览'), glyph: 'open-preview', open },
						...(!joined.length ? [{ id: 'openWorkbench', label: t('Open in Workbench', '在工作台中打开'), glyph: 'layout', open }] : [])];
				}
				return [primary, ...(!target && joined.length ? [action(true, joined)] : [])];
			},
			openStore: () => { this.select('store'); (this.collapsed ? this.toggle : this.tabButtons.get('store'))?.focus(); },
			readStoreUpdate: project => this.state?.platform ? commands.executeCommand<string>('studio.internalGetStoreProjectUpdate', { uri: project.uri }) : Promise.resolve(undefined),
			installStoreUpdate: (project, install) => commands.executeCommand('studio.upgradeStoreInstallation', { uri: project.uri, waitForInstall: true, install }),
			project: (project, entryId) => project.remote ? this.runRemoteAction('studio.internalOpenRemoteLibraryProject', project) : actions.project(project, entryId),
			openLabel: project => project.remote ? t('Open remote project', '打开远程项目') : actions.openLabel?.(project) ?? openProjectLabel(project, t),
			canRemove: project => project.remote ? !!this.remoteOwner() : actions.canRemove?.(project) ?? true,
			remove: project => project.remote ? this.runRemoteAction('studio.internalRemoveRemoteLibraryProject', project, true) : actions.remove(project),
			importProjects: () => importProjects(),
		}, () => {
			if (this.active !== 'library') { return; }
			if (this.workbenchDetails && !this.library.detailOpen) {
				// The library can finish refreshing before select() supplies its requested URI.
				queueMicrotask(() => {
					if (!this._store.isDisposed && this.workbenchDetails && !this.library.detailOpen) { this.select('workbench'); }
				});
			}
			this.updateNavigation();
		}));
		this._register(addDisposableListener(this.element.ownerDocument, 'visibilitychange', () => this.updateLibraryVisibility()));
		this._register(addDisposableListener(mainWindow, 'focus', () => { if (this.remoteOwner()) { this.remoteRefresh.schedule(); } }));
		this.store = this._register(new LaunchpadStore(t, actions, () => this.updateNavigation()));
		this.storePage.append(this.store.element);
		if (onlineStore) {
			this._register(onlineStore);
			this._register(onlineStore.onDidChangePage(() => this.updateNavigation()));
			onlineStore.element.hidden = true;
			this.storePage.append(onlineStore.element);
		}
		if (actions.profile) { this.profile = this._register(new LaunchpadProfile(t, actions.profile, this.picker, () => this.updateNavigation(), actions.botChats?.storage)); }
		const community = element('div', 'lp-community'); community.append(icon('organization'), element('h1', '', t('Community', '社区')), element('p', '', t('Coming soon', '暂未开放')));
		const savedPage = this.savedPage();
		for (const [id, page] of [['home', this.home.element], ['store', this.storePage], ['library', this.library.element], ['downloads', this.downloads.element], ['community', community], ['profile', this.profile?.element],
			['notifications', this.center?.element], ['workbench', this.workbench?.element]] as const) {
			if (!page) { continue; }
			if (id === savedPage) { this.active = id; }
			page.id = `lp-page-${id}`; page.setAttribute('role', 'region');
			if (id === 'workbench') { page.ariaLabel = t('Workbench', '工作台'); }
			else { page.setAttribute('aria-labelledby', `lp-tab-${id}`); }
			this.panels.append(page);
		}
		const foot = element('footer', 'lp-sidebar-footer');
		this.latestNotice = button('', '', () => {
			const latest = this.actions.center?.summary?.latest;
			if (latest) { void this.showNotificationPreview(latest); }
		}, 'lp-latest-notice');
		this.latestNotice.hidden = true;
		const details = (event: MouseEvent | KeyboardEvent) => {
			const item = this.actions.center?.summary?.latest;
			if (item) { this.center?.detailsMenu(this.latestNotice, item, event, () => this.showNotificationDetails(item)); }
		};
		this.latestNotice.addEventListener('contextmenu', details);
		this.latestNotice.addEventListener('keydown', event => {
			if (event.key === 'ContextMenu' || event.key === 'F10' && event.shiftKey) { details(event); }
		});
		const commandsBar = element('div', 'lp-window-actions');
		commandsBar.append(this.indexHost);
		if (release) { commandsBar.append(this._register(new StudioLaunchpadUpdate(t, release)).element); }
		foot.append(this.latestNotice, this.settingsButton);
		if (this.workbench) {
			location.insertBefore(this.workbench.returnToSource, this.pageButton);
			location.append(icon('chevron-right'), this.workbench.currentName, this.workbench.gitPreview, this.workbench.workingFolder);
			commandsBar.append(this.workbench.folderBot, this.workbench.workspace);
		}
		chrome.append(commandsBar);
		this.sidebar.append(this.workbench?.rail ?? sidebarScroll, foot);
		this.drop.append(icon('folder-opened'), t('Drop folders to import projects', '松开以导入项目文件夹')); this.drop.hidden = true;
		this.element.append(chrome, this.shade, this.sidebar, this.panels, this.drop, this.picker.dialog);
		this.setupSidebar(controls, commandsBar, utilities);
		if (this.workbench && (savedPage === 'newTask' || savedPage === 'workbenchHome')) {
			this.active = 'workbench';
			this.workbench.showHome(savedPage === 'newTask');
		}
		this.select(this.active);
		if (savedPage) { this.rememberPage(); }
		if (this.active === 'home') { actions.botChats?.storage.store(homeSeenKey, true, StorageScope.PROFILE, StorageTarget.MACHINE); }
	}

	private assistant() {
		const state = this.state;
		if (!state || state.libraryLoading || state.libraryPreview) { return; }
		const project = state.builtinProjects?.find(p => p.builtin && p.projectId === assistantProjectId && !p.previewOnly);
		if (!project || !this.actions.botChats?.localUri(project)) { return; }
		const entry = workbenchEntries(project).find(e => e.type === 'bot' && (!e.entryId || e.entryId === 'main'));
		return entry && { project, entry };
	}

	private setupSidebar(controls: HTMLElement, commandsBar: HTMLElement, utilities: HTMLElement): void {
		const storage = this.actions.botChats?.storage;
		const resize = element('div', 'lp-sidebar-resize');
		resize.tabIndex = 0;
		resize.setAttribute('role', 'separator');
		resize.setAttribute('aria-orientation', 'vertical');
		resize.ariaLabel = this.t('Resize sidebar', '调整侧栏宽度');
		resize.setAttribute('aria-valuemin', '252');
		resize.setAttribute('aria-valuemax', '420');
		this.sidebar.append(resize);
		let width = storage?.getNumber('studio.launchpad.width', StorageScope.PROFILE, 296) ?? 296;
		const setWidth = (value: number, save: boolean) => {
			width = Math.min(420, Math.max(252, Math.round(value)));
			this.element.style.setProperty('--lp-width', width + 'px');
			resize.setAttribute('aria-valuenow', String(width));
			if (save) {
				storage?.store('studio.launchpad.width', width, StorageScope.PROFILE, StorageTarget.MACHINE);
				this.saveSplashWidth();
			}
		};
		setWidth(width, false);
		resize.onpointerdown = e => { if (!e.button) { resize.setPointerCapture(e.pointerId); e.preventDefault(); } };
		resize.onpointermove = e => { if (resize.hasPointerCapture(e.pointerId)) { setWidth(e.clientX - this.element.getBoundingClientRect().left, false); } };
		resize.onlostpointercapture = () => setWidth(width, true);
		resize.ondblclick = () => setWidth(296, true);
		resize.onkeydown = e => {
			if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) { return; }
			if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); setWidth(width + (e.key === 'ArrowRight' ? 1 : -1) * 12, true); }
		};
		const reset = () => {
			// Reuse the same buttons and search anchor in the compact drawer.
			if (this.compact.matches) {
				utilities.prepend(this.brand);
				this.sidebar.prepend(utilities);
			} else {
				controls.append(this.brand);
				commandsBar.append(utilities);
			}
			this.setCollapsed(this.compact.matches || !!storage?.getBoolean('studio.launchpad.collapsed', StorageScope.PROFILE));
		};
		this._register(addDisposableListener(this.compact, 'change', reset));
		this.shade.onclick = () => this.setCollapsed(true);
		this.element.addEventListener('keydown', e => {
			if (this.compact.matches && !this.collapsed && e.key === 'Escape' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && !e.defaultPrevented && !this.picker.dialog.open && !this.search.isOpen) {
				this.setCollapsed(true); this.toggle.focus();
			}
		});
		reset();
	}

	private saveSplashWidth(): void {
		if (this.compact.matches) { return; }
		const width = this.collapsed ? 0 : Number.parseInt(this.element.style.getPropertyValue('--lp-width'), 10);
		try { mainWindow.sessionStorage.setItem('studio.launchpad.splashSide', String(width)); } catch { /* Optional layout hint. */ }
	}

	private setCollapsed(value: boolean): void {
		if (value) { this.accountUsage.hide(); }
		this.collapsed = value;
		this.saveSplashWidth();
		this.sidebar.hidden = value;
		this.element.classList.toggle('lp-collapsed', value);
		this.toggle.setAttribute('aria-expanded', String(!value));
		this.shade.hidden = !this.compact.matches || value;
		this.panels.inert = !this.shade.hidden;
		if (!this.compact.matches) { this.actions.botChats?.storage.store('studio.launchpad.collapsed', value, StorageScope.PROFILE, StorageTarget.MACHINE); }
	}

	private get storeDetail(): 'project' | 'extension' | undefined {
		if (this.active !== 'store') { return undefined; }
		return this.state?.platform ? this.onlineStore?.detail : this.store.detailOpen ? 'project' : undefined;
	}

	private source(): NoticeCategory | undefined {
		return this.active === 'profile' ? 'collaboration' : this.active === 'store' || this.active === 'library' ? this.active : undefined;
	}

	showNotifications(category?: NoticeCategory): void {
		if (!this.center) { return; }
		if (this.active !== 'notifications') { this.previousTab = this.active; }
		this.center.configure(category);
		this.select('notifications');
	}

	showNotificationDetails(row: StudioNotice): void {
		this.showNotifications();
		void this.center?.show(row.id, true, row);
	}

	async showNotificationPreview(row: StudioNotice): Promise<boolean> {
		if (row.projectGroup) {
			this.showNotificationDetails(row);
			return false;
		}
		return this.center?.activate(row) ?? false;
	}

	async activateNotification(id: string): Promise<void> {
		const inbox = this.actions.center;
		if (!inbox) { return; }
		try {
			const row = inbox.summary?.previews.find(item => item.id === id) ?? inbox.cachedNotice(id) ??
				await inbox.request<StudioNotice>({ kind: 'open', id });
			if (row?.id === id) { await this.showNotificationPreview(row); return; }
		} catch { /* Show the inbox if the notification has been withdrawn. */ }
		this.showNotifications();
	}

	private async openNotification(row: StudioNotice, destination: NoticeDestination): Promise<boolean> {
		const target = row.target;
		if (!target || (row.origin === 'online' && row.task === 'done')) {
			if (this.active !== 'notifications') { this.showNotifications(); }
			this.center?.expand(row.id);
			return false;
		}
		if (target.type === 'chat' && target.id) { void this.openChat({ conversation: target.id, title: row.title }); return false; }
		if (target.type === 'im-group' && target.id) { void this.openChat({ conversation: 'group_' + target.id, title: row.detail }); return false; }
		if (target.type === 'friend') { this.showSocial('people'); return false; }
		if (target.type === 'join' && target.ref) { void this.openChat({ conversation: 'group_' + target.ref, title: row.detail }); return false; }
		if (row.origin === 'online') {
			const web = destination === 'web' || destination === 'native';
			const scope = this.actions.center?.scope;
			try {
				const request = web ? { kind: 'settings', id: row.id } : { kind: 'studio', id: row.id, destination };
				if (await this.actions.center?.request(request)) { return web; }
			} catch { /* The session can expire between a preview and its activation. */ }
			if (scope === this.actions.center?.scope) { this.notifications.warn(this.t('Could not open this notification.', '无法打开这条通知。')); }
			return false;
		}
		if (target.type === 'download') { this.select('downloads'); this.downloads.reveal(target.id); return false; }
		if (target.type === 'permissions') { void this.commands.executeCommand('studio.openSettings', { section: 'permissions', target: 'user' }); return false; }
		if (row.assistant && target.type === 'run' && target.ref === assistantProjectId && target.session) {
			const owner = this.actions.center?.scope;
			const { folder, workspace } = row.assistant;
			for (const value of [workspace, folder]) {
				if (!owner || owner !== this.actions.center?.scope || !value || !value.startsWith('file:///')) { continue; }
				try {
					const uri = URI.parse(value, true);
					if (uri.query || uri.fragment || uri.authority || value === workspace && !uri.path.endsWith('.code-workspace')) { continue; }
					if (await this.actions.openAssistant?.(uri, value === workspace, { conversationId: target.session, assistantNotice: row.id })) { return true; }
				} catch { /* A removed workspace file can still have a valid original folder. */ }
			}
			if (owner === this.actions.center?.scope) { this.notifications.warn(this.t('The original assistant folder is unavailable.', '找不到原来的助手工作文件夹。')); }
			return false;
		}
		const projects = [...this.state?.recent ?? [], ...this.state?.builtinProjects ?? [], ...this.state?.windows ?? []];
		const matches = (p: LaunchpadProject) => {
			if (!row.uri || target.ref && p.projectId !== target.ref) { return false; }
			const local = this.actions.botChats?.localUri(p);
			return p.uri === row.uri || local === row.uri || URI.parse(local ?? p.uri).toString() === URI.parse(row.uri).toString();
		};
		const builtIn = target.ref && row.uri?.endsWith('/project') && row.uri.includes('/builds/')
			? this.state?.builtinProjects?.find(p => p.projectId === target.ref && !p.previewOnly) : undefined;
		const project = projects.find(matches) ?? builtIn;
		if (project && target.type === 'run' && target.entry && target.ref) {
			if (!target.id && this.actions.openProjectSchedules) { this.actions.openProjectSchedules(project, target.entry); return false; }
			const entry = workbenchEntries(project).find(candidate => candidate.entryId === target.entry);
			if (entry && this.workbench && target.id) {
				this.select('workbench');
				this.workbench.openPreview(project, entry, { requestId: generateUuid(), entryId: target.entry, projectId: target.ref,
					...(target.session ? { conversationId: target.session, turnId: row.turnId } : { runId: target.id }) });
				return false;
			}
		}
		this.select('library', project?.uri);
		if (!project && target.type === 'update') { this.library.showUpdates(); }
		else if (!project) { this.notifications.warn(this.t('Project not found in Library.', '未能在仓库中找到项目。')); }
		return false;
	}

	private goBack(): void {
		if (this.active === 'notifications') { this.select(this.previousTab); return; }
		if (this.active === 'profile' && this.profile?.detailLabel) {
			this.profile.back();
		} else if (this.active === 'library' && !this.workbenchDetails && (this.library.detailOpen || this.library.groupName)) {
			this.library.back();
		} else if (this.storeDetail) {
			if (this.state?.platform) { this.onlineStore?.showCatalog(); }
			else { this.store.showCatalog(true); }
		} else if (this.workbench) { this.select('workbench'); }
	}

	private updateNavigation(): void {
		const t = this.t;
		const library = this.active === 'library';
		const detail = library && this.library.detailOpen;
		const group = library && !this.workbenchDetails ? this.library.groupName : undefined;
		const store = this.storeDetail;
		const root = this.workbenchDetails ? 'workbench' : this.active;
		const social = this.active === 'profile' ? this.profile?.detailLabel : undefined;
		const socialParent = social ? this.profile?.parentLabel : undefined;
		const path = JSON.stringify([root, detail, group, store, social, socialParent]);
		if (path === this.navigationPath) { return; }
		this.navigationPath = path;
		this.sourceButton.hidden = !this.center || !this.source();
		const page = root === 'notifications' ? t('Notifications', '通知中心') : root === 'home' ? this.brand.title : root === 'workbench' ? t('Workbench', '工作台') : this.tabButtons.get(root)?.title ?? '';
		const parent = this.active === 'notifications' ? this.tabButtons.get(this.previousTab)?.title ?? t('Workbench', '工作台') : socialParent ?? (detail && group ? group : store || detail || group ? page : t('Workbench', '工作台'));
		this.back.hidden = this.active === 'home' || this.active === 'workbench' || !(this.workbench || store || detail || group || social);
		this.back.title = this.back.ariaLabel = t(`Back to ${parent}`, `返回${parent}`);
		this.pageName.textContent = this.pageButton.title = this.pageButton.ariaLabel = page;
		this.pageButton.setAttribute('aria-controls', `lp-page-${root}`);
		this.library.setIndexHost(detail && !this.workbenchDetails ? this.indexHost : undefined);
		this.detailPath.hidden = !(detail || store || group || social);
		this.detailPath.replaceChildren();
		if (group && detail) {
			const buttonGroup = button('', '', () => this.library.back(), 'lp-path-group');
			buttonGroup.append(element('span', '', group));
			buttonGroup.title = group;
			this.detailPath.append(icon('chevron-right'), buttonGroup);
		}
		if (!this.detailPath.hidden) {
			const details = store === 'extension' ? t('Extension details', '插件详情') : t('Project details', '项目详情');
			const label = social ?? (detail || store ? details : group!);
			const current = element('span', 'lp-path-current', label);
			current.title = label;
			current.setAttribute('aria-current', 'page');
			this.detailPath.append(icon('chevron-right'), current);
		}
	}

	private savedPage(): string | undefined {
		// A reload can happen before the profile's batched write reaches disk.
		try {
			const page = mainWindow.sessionStorage.getItem(lastPageKey);
			if (page) { return page; }
		} catch { /* The profile remains available when browser storage is disabled. */ }
		return this.actions.botChats?.storage.get(lastPageKey, StorageScope.PROFILE);
	}

	private rememberPage(): void {
		const storage = this.actions.botChats?.storage;
		if (!storage) { return; }
		// The Workbench and Collaboration restore their own account-scoped selections.
		const page = this.workbench && (this.workbenchDetails || this.active === 'workbench') ? this.workbench.page : this.active;
		try { mainWindow.sessionStorage.setItem(lastPageKey, page); } catch { /* Optional reload hint. */ }
		if (storage.get(lastPageKey, StorageScope.PROFILE) !== page) {
			storage.store(lastPageKey, page, StorageScope.PROFILE, StorageTarget.MACHINE);
		}
	}

	select(id: Tab, projectUri?: string, fromWorkbench = false): void {
		if (id !== 'library') { this.library.closeBotModal(); }
		if (this.active === 'profile') { this.profile?.closeDetail(); }
		const changed = this.active !== id || this.workbenchDetails !== fromWorkbench;
		this.active = id;
		this.workbenchDetails = id === 'library' && fromWorkbench;
		if (changed) { this.rememberPage(); }
		if (id === 'home') { this.brand.setAttribute('aria-current', 'page'); this.home.element.scrollTop = 0; }
		else { this.brand.removeAttribute('aria-current'); }
		if (this.compact.matches) { this.setCollapsed(true); }
		for (const [tab, b] of this.tabButtons) {
			if (tab === id && !this.workbenchDetails) { b.setAttribute('aria-current', 'page'); } else { b.removeAttribute('aria-current'); }
		}
		this.element.dataset.page = id;
		for (const page of Array.from(this.panels.children) as HTMLElement[]) { page.hidden = page.id !== `lp-page-${id}`; }
		if (this.state) { this.update(this.state); }
		if (id === 'library') { this.library.show(projectUri, !!projectUri); }
		if (id === 'store') { this.store.showCatalog(false); }
		this.updateNavigation();
		if (!this.state) { this.updateLibraryVisibility(); }
	}

	message(options: { type: 'warning' | 'question'; message: string; detail?: string; buttons: string[]; cancelId?: number; defaultId?: number; noLink?: boolean }): Promise<{ response: number }> {
		return this.picker.message(options);
	}

	private fileOptions(): LaunchpadOption[] { return [{ label: this.t('Open folder…', '打开文件夹…'), glyph: 'folder-opened', run: this.actions.open }, { label: this.t('Open workspace…', '打开工作区…'), glyph: 'project', run: this.actions.workspace }]; }
	private openOptions(origin: HTMLElement): void {
		this.search.close();
		this.picker.choices(this.t('Open project…', '打开项目…'), this.fileOptions(), origin);
	}
	shortcut(event: KeyboardEvent): void {
		if (this.element.hidden || this.library.hasBotModal || this.picker.dialog.open || event.defaultPrevented || event.isComposing || event.altKey || !(event.target instanceof Node)) { return; }
		// The native search widget is a sibling of the Launchpad, not a child.
		if (!this.search.isOpen && !this.element.contains(event.target) && event.target !== mainWindow.document.body) { return; }
		const key = event.key.toLowerCase();
		const f1 = key === 'f1' && !event.ctrlKey && !event.metaKey && !event.shiftKey;
		const primary = event.ctrlKey !== event.metaKey;
		const action = primary && ['p', 'f', 'o'].includes(key) && (!event.shiftKey || key === 'p') && !(isMacintosh && key === 'f' && !event.metaKey);
		if (!f1 && !action) { return; }
		event.preventDefault(); event.stopImmediatePropagation(); if (key === 'o') { this.openOptions(this.commandCenter); } else { this.search.show(f1 || event.shiftKey); }
	}
	get canDropProject(): boolean { return !this.element.hidden && !this.state?.libraryLoading && !this.state?.libraryPreview && !this.picker.dialog.open && !this.search.isOpen && !this.library.hasBotModal; }
	setProjectDropActive(active: boolean): void { this.drop.hidden = !active; }
	setVisible(visible: boolean): void {
		if (!visible) { this.accountUsage.hide(); this.library.closeBotModal(); }
		this.element.hidden = !visible;
		this.drop.hidden = true;
		this.updateLibraryVisibility();
		this.updateStoreVisibility();
	}
	private updateLibraryVisibility(): void {
		const visible = !this.element.hidden && !this.element.ownerDocument.hidden;
		this.library.setVisible(visible && this.active === 'library', visible);
		if (this.state) {
			this.workbench?.update({ ...this.state, recent: [...this.state.recent, ...this.remoteProjects],
				workbenchPending: this.state.workbenchPending || this.remotePending }, visible, this.active === 'workbench');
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
	focusSettings(): void { (this.collapsed ? this.toggle : this.settingsButton).focus({ preventScroll: true }); }
	closePicker(): void { this.search.close(); this.picker.close(); }
	closeBotModal(): void { this.library.closeBotModal(); }
	projectTransfer(p: ProjectTransfer, reveal: boolean): boolean {
		const account = this.state?.account;
		if (!p?.scope) { return false; }
		if (p.source === 'preview') {
			if (p.scope !== downloadScope(account) || (p.kind !== 'install' && p.kind !== 'update')) { return false; }
		} else if (account?.scopeKey && p.scope !== account.scopeKey || account?.status === 'signed-out' || account?.status === 'expired' || account?.storeScopeKey) {
			return false;
		}
		if (!this.downloads.update(p)) { return false; }
		if (['complete', 'failed', 'cancelled'].includes(p.stage) && this.actions.center?.scope === p.scope) {
			void this.actions.center.request({ kind: 'transfer', id: p.id, title: p.title, version: p.version, stage: p.stage, operation: p.kind }).catch(() => undefined);
		}
		if (p.kind === 'update' && p.source !== 'preview' && p.stage === 'complete') { this.library.refreshStoreUpdates(); }
		if (reveal) {
			if (this.active !== 'downloads') { this.select('downloads'); }
			this.downloads.showActive();
		}
		return true;
	}
	refreshLibraryActivity(): void {
		this.workbench?.refreshActivity();
		if (this.active === 'library' && !this.element.hidden && !document.hidden) { void this.library.refreshActivity(); }
	}
	openChat(target: LaunchpadChatTarget): Promise<boolean> {
		this.closePicker();
		if (this.active !== 'profile') { this.showSocial('activity'); }
		else if (this.compact.matches) { this.setCollapsed(true); }
		return this.profile?.openChat(target) ?? Promise.resolve(false);
	}

	refreshSocial(): void { this.profile?.refresh(); }
	refreshDirectory(): void { this.profile?.refreshDirectory(); }
	showSocial(section: 'activity' | 'people' | 'favorites'): void { if (this.profile) { this.select('profile'); this.profile.select(section); } }
	showImportedProjects(): void { this.library.resetFilters(); this.select('library'); }

	addProjects(uris: readonly string[], reveal = true, source?: 'folderImport'): void {
		if (!this.workbench || !uris.length) { return; }
		if (reveal) { this.library.resetFilters(); this.select('workbench'); }
		this.workbench.addProjects(uris, reveal, source);
	}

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
		if (result?.owner !== owner) { this.updateLibrary(); this.updateLibraryVisibility(); return; }
		this.remoteProjects = result.projects;
		this.actions.rememberRemoteProjects?.(owner, result.projects);
		this.updateLibraryVisibility();
		this.updateLibrary();
		this.search.update();
	}

	private async importRemoteProject(value: string, toWorkbench: boolean): Promise<void> {
		try {
			const result = await this.commands.executeCommand<{ owner: string; uri: string }>('studio.internalImportRemoteLibraryProject', value);
			const owner = result?.owner;
			if (!owner || owner !== this.remoteOwner() || this._store.isDisposed) { return; }
			await this.refreshRemoteProjects();
			if (owner !== this.remoteOwner() || this._store.isDisposed) { return; }
			if (toWorkbench && this.remoteProjects.some(project => project.uri === result.uri)) { this.addProjects([result.uri], true); }
			else { this.showImportedProjects(); }
		} catch (error) { this.notifications.error(error instanceof Error ? error : String(error)); }
	}

	private runRemoteAction(command: string, project: LaunchpadProject, refresh = false): void {
		const owner = this.remoteOwner();
		if (!owner) { return; }
		void this.commands.executeCommand(command, project.uri, owner).then(async () => {
			if (refresh && owner === this.remoteOwner()) { await this.refreshRemoteProjects(); }
		}, error => this.notifications.error(error));
	}

	get workbenchReadyToShow(): boolean {
		return this.active === 'workbench' && !!this.workbench?.hasStartupContent;
	}

	private libraryMounted = false;

	private updateLibrary(): void {
		const state = this.state;
		if (!state) { return; }
		const scope = state.platform && state.account?.signedIn ? state.account.scopeKey ?? 'signed-in' : '';
		if (!this.libraryMounted && this.active !== 'library') {
			// Keep the sidebar current before the first visit without rendering the shelves.
			const ready = state.platform && !state.libraryLoading && !state.libraryPreview;
			this.library.watchStoreUpdates(ready ? [...state.windows, ...state.recent] : [], ready ? JSON.stringify([scope, state.account?.workspaceOwner]) : undefined);
			return;
		}
		this.libraryMounted = true;
		const restoringRemote = this.remotePending || !this.remoteOwner() && (state.libraryPreview || state.account?.status === 'checking');
		this.library.update([...state.recent, ...this.remoteProjects], state.windows, state.canCreate, scope,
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
		const scope = downloadScope(state.account);
		this.downloads.setScope(scope, this.active === 'downloads');
		this.previewTransfers.setScope(scope);
		if (this.active === 'home') {
			const ready = !state.libraryLoading && !state.libraryPreview;
			this.home.update(!!this.assistant(), !ready || !!state.workbenchPending, ready, state.account?.welcomePack);
		}
		if (state.libraryLoading || state.libraryPreview) { this.setProjectDropActive(false); }
		// The preview avatar's name is only an initial, not the account's display name.
		const accountLabel = !state.toolbar || state.toolbar.key === state.account?.scopeKey ? state.account?.name : undefined;
		this.accountUsage.update(state.platform && accountLabel && state.account?.signedIn ? state.account.billingScope : undefined);
		this.settingsButton.title = this.accountUsage.enabled ? '' : this.settingsButton.ariaLabel!;
		this.accountName.textContent = accountLabel || this.t('Settings', '设置');
		if (previous?.account?.scopeKey !== state.account?.scopeKey || previous?.account?.workspaceOwner !== state.account?.workspaceOwner || previous?.account?.signedIn !== state.account?.signedIn) { this.closePicker(); }
		const toolbar = state.toolbar ?? { key: state.account?.scopeKey, avatar: state.account, unread: state.notificationUnread };
		const initial = Array.from(toolbar.avatar?.name ?? '')[0] ?? '';
		const src = toolbar.avatar?.avatarUrl;
		if (!this.avatarFace || this.avatarFace.key !== toolbar.key || this.avatarFace.initial !== initial || this.avatarFace.src !== src) {
			this.settingsButton.replaceChildren(avatar(initial, src), this.accountName, icon('settings-gear'));
			this.avatarFace = { key: toolbar.key, initial, src };
		}
		const summary = this.actions.center?.summary;
		const notice = summary?.latest;
		this.latestNotice.hidden = !notice;
		const count = summary?.unread ?? 0;
		this.total.hidden = count === 0;
		this.total.textContent = count > 99 ? '99+' : String(count);
		this.bell.ariaLabel = count ? this.t(`${count} unread notifications`, `${count} 条未读通知`) : this.bell.title;
		for (const [key, badge] of this.badges) {
			const unread = summary?.counts[key] ?? 0;
			badge.hidden = unread === 0;
			badge.textContent = unread > 99 ? '99+' : String(unread);
			badge.ariaLabel = badge.title + ' ' + unread;
		}
		this.center?.update(this.active === 'notifications');
		if (notice !== this.latestItem) {
			this.latestItem = notice;
			this.noticeContent.textContent = this.latestNotice.title = notice ? [notice.title, notice.detail].filter(Boolean).join(': ') : '';
			this.latestNotice.replaceChildren(...(notice ? [noticeMark(notice), this.noticeContent] : []));
		}
		this.bell.classList.toggle('lp-has-unread', toolbar.unread && !count);
		this.updateLibraryVisibility();
		this.updateLibrary();
		this.updateStoreVisibility();
		if (this.active === 'store' && state.platform !== previous?.platform) { this.updateNavigation(); }
		this.profile?.update(this.active === 'profile', state.platform, state.account, state.inbox, state.collaborationPending);
		this.picker.update();
		this.search.update();
	}
}
