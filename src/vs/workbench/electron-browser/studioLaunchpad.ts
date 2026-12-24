/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { ProjectTransfer } from '../browser/studioLaunchpadTransfers.js';
import { DataTransfers } from '../../base/browser/dnd.js';
import { addDisposableListener, DragAndDropObserver } from '../../base/browser/dom.js';
import { mainWindow } from '../../base/browser/window.js';
import { raceTimeout, RunOnceScheduler, Throttler } from '../../base/common/async.js';
import { mountStudioBotManagement } from '../browser/studioBotManagementView.js';
import { mountStudioCredentials } from '../browser/studioBotDialog.js';
import { Emitter, Event } from '../../base/common/event.js';
import { Disposable, toDisposable } from '../../base/common/lifecycle.js';
import { ResourceSet } from '../../base/common/map.js';
import { Schemas } from '../../base/common/network.js';
import { basenameOrAuthority, extUriBiasedIgnorePathCase } from '../../base/common/resources.js';
import { MicrotaskDelay } from '../../base/common/symbols.js';
import { URI } from '../../base/common/uri.js';
import { generateUuid } from '../../base/common/uuid.js';
import { ipcRenderer, webUtils } from '../../base/parts/sandbox/electron-browser/globals.js';
import { getNLSLanguage } from '../../nls.js';
import { IClipboardService } from '../../platform/clipboard/common/clipboardService.js';
import { CommandsRegistry, ICommandService } from '../../platform/commands/common/commands.js';
import { IContextKeyService } from '../../platform/contextkey/common/contextkey.js';
import { IContextMenuService } from '../../platform/contextview/browser/contextView.js';
import { IFileDialogService } from '../../platform/dialogs/common/dialogs.js';
import { containsDragType } from '../../platform/dnd/browser/dnd.js';
import { IExtensionStorageService } from '../../platform/extensionManagement/common/extensionStorage.js';
import { FileOperationResult, IFileService, toFileOperationResult } from '../../platform/files/common/files.js';
import { IHoverService } from '../../platform/hover/browser/hover.js';
import { IInstantiationService } from '../../platform/instantiation/common/instantiation.js';
import { INativeHostService } from '../../platform/native/common/native.js';
import { INotificationService } from '../../platform/notification/common/notification.js';
import { IOpenerService } from '../../platform/opener/common/opener.js';
import { IProductService } from '../../platform/product/common/productService.js';
import { IQuickInputService } from '../../platform/quickinput/common/quickInput.js';
import { IStorageService } from '../../platform/storage/common/storage.js';
import { IUpdateService } from '../../platform/update/common/update.js';
import { IUserDataProfilesService } from '../../platform/userDataProfile/common/userDataProfile.js';
import { isSingleFolderWorkspaceIdentifier, isWorkspaceIdentifier } from '../../platform/workspace/common/workspace.js';
import { IWorkspaceTrustManagementService } from '../../platform/workspace/common/workspaceTrust.js';
import { parseStudioReleaseProject } from '../../platform/window/common/studioReleaseProject.js';
import { emptyStudioTrayNotifications, IStudioTrayNotifications, studioTrayPreviewLimit } from '../../platform/windows/common/studioTrayNotifications.js';
import { IWorkspacesService, isRecentFolder } from '../../platform/workspaces/common/workspaces.js';
import { IStudioStartService, isStudioProjectScopeReady } from '../browser/parts/editor/studioStart.js';
import { INativeWorkbenchEnvironmentService } from '../services/environment/electron-browser/environmentService.js';
import { projectUsageBridge } from '../browser/studioProjectUsage.js';
import { projectHistoryFields, projectRuntimeDependencyReader } from '../browser/studioProjectDetails.js';
import { IWebviewService } from '../contrib/webview/browser/webview.js';
import { IAuxiliaryWindowService } from '../services/auxiliaryWindow/browser/auxiliaryWindowService.js';
import type { StudioNotificationInbox } from '../browser/studioNotificationInbox.js';
import { IWebviewViewService } from '../contrib/webviewView/browser/webviewViewService.js';
import { IWorkbenchLayoutService, Parts } from '../services/layout/browser/layoutService.js';
import { removeStudioLaunchpadSplash } from './studioLaunchpadSplash.js';
import { STUDIO_LAUNCHPAD_BAR_HEIGHT } from '../common/studioBranding.js';
import { type LibraryPreviewScope, type LibrarySnapshot, StudioLibrarySnapshot, validPreviewScope } from './studioLibrarySnapshot.js';
import { StudioLaunchpadUnreadPreview } from './studioLaunchpadUnreadPreview.js';
import { LaunchpadInbox, LaunchpadProject, LaunchpadState, type LaunchpadToolbar, StudioLaunchpadView } from '../browser/studioLaunchpadView.js';
import { LaunchpadApp, LaunchpadAppView, StudioChatWindow } from './studioChatWindow.js';
import { InboxAction, launchpadAccount, LaunchpadDirectory, LaunchpadMenuAccount, SocialResult, StudioNotice, studioNoticeTitle } from '../browser/studioLaunchpadProfile.js';
import { CatalogPage } from '../browser/studioLaunchpadStore.js';
import { StudioLaunchpadStoreFrame } from '../browser/studioLaunchpadStoreFrame.js';
import { LaunchpadProjectMetadata, projectCoverReader, setLibraryPinned } from '../browser/studioLaunchpadCards.js';
import type { LibraryDetailAction, LibraryProjectCategory } from '../browser/studioLaunchpadLibrary.js';
import type { LibraryAppearance } from '../browser/studioPublishedProjects.js';
import { StudioLaunchpadSettings } from '../browser/studioLaunchpadSettings.js';
import '../browser/media/studioLaunchpad.css';

type LibraryExtras = { projects: LaunchpadProject[]; hiddenUris: string[] };
type BuiltinLibrary = { projects: LaunchpadProject[]; pending?: boolean };
type ProjectWindow = LaunchpadProject & { studioWorkspaceOwner?: string | null };
interface ProjectOpenOptions {
	entryId?: string;
	conversationId?: string;
	current?: () => boolean;
	newWindow?: boolean;
}
const workstationExtensionId = 'studio.studio-workstation';

export class StudioLaunchpad extends Disposable {
	private readonly view: StudioLaunchpadView;
	private readonly chat: StudioChatWindow;
	private readonly settings: StudioLaunchpadSettings;
	private readonly appRequests = new Map<string, string>();
	private windows: ProjectWindow[] = [];
	private recent: LaunchpadProject[] = [];
	private startVisibilitySettled = false;
	private hasProjectSnapshot = false;
	private readonly cache: StudioLibrarySnapshot;
	private readonly unreadPreview: StudioLaunchpadUnreadPreview;
	private previewScope?: LibraryPreviewScope;
	private blockedOwner?: string;
	private preview?: LibrarySnapshot;
	private appearance?: LibraryAppearance;
	private presentedPreview = new Map<string, LaunchpadProject>();
	private previewEpoch = 0;
	private readonly scopeChange = this._register(new Emitter<void>());
	private readonly previewOpens = new Set<string>();
	private builtinPending = true;
	private readonly saveLibrary = this._register(new RunOnceScheduler(() => this.rememberLibrary(), 150));
	private latestLibrary?: { scope: LibraryPreviewScope; data: LibrarySnapshot };
	private managedWorkspaceRoots?: URI[];
	private builtinWorkspaceUris = new Set<string>();
	private readonly savedProjects = new Map<string, LaunchpadProjectMetadata & { name?: string; lastOpened?: number }>();
	private readonly missing = new Set<string>();
	private readonly editsSinceSnapshot = new Map<number, boolean>();
	private inbox?: LaunchpadInbox;
	private libraryCategory?: LibraryProjectCategory;
	private libraryExtras?: LibraryExtras;
	private builtinProjects?: LaunchpadProject[];
	private readonly openingManaged = new Set<string>();
	private readonly openingBuiltins = new Set<string>();
	private account?: LaunchpadState['account'];
	private windowRevision = 0;
	private libraryCategoryRevision = 0;
	private inboxRevision = 0;
	private noticeRevision = 0;
	private socialUnread?: boolean;
	private socialTrayNotices: StudioNotice[] = [];
	private imTrayNotices?: IStudioTrayNotifications;
	private imTrayRevision = 0;
	private trayScope = generateUuid();
	private trayPublished?: string;
	private readonly noticeReads = this._register(new Throttler());
	private readonly refreshProjects = this._register(new RunOnceScheduler(() => void this.readProjects().catch(() => undefined), 100));
	private readonly language = getNLSLanguage() ?? 'en';
	private readonly refreshInbox = this._register(new RunOnceScheduler(() => void this.readInbox(), 160));
	private readonly refreshLibraryCategory = this._register(new RunOnceScheduler(() => void this.readLibraryProducts(), 100));
	private readonly refreshBuiltins = this._register(new RunOnceScheduler(() => void this.readBuiltins(), 100));
	private readonly builtinReads = this._register(new Throttler());
	private readonly startupHandoff = this._register(new RunOnceScheduler(() => this.revealLaunchpad(), 250));

	constructor(
		private readonly notices: StudioNotificationInbox,
		@IStudioStartService private readonly start: IStudioStartService,
		@INativeHostService private readonly native: INativeHostService,
		@INativeWorkbenchEnvironmentService private readonly environment: INativeWorkbenchEnvironmentService,
		@IWorkspacesService private readonly workspaces: IWorkspacesService,
		@IWorkbenchLayoutService layout: IWorkbenchLayoutService,
		@ICommandService private readonly commands: ICommandService,
		@IFileDialogService private readonly dialogs: IFileDialogService,
		@INotificationService notifications: INotificationService,
		@IOpenerService opener: IOpenerService,
		@IWebviewService webviews: IWebviewService,
		@IContextKeyService contextKeys: IContextKeyService,
		@IWorkspaceTrustManagementService trust: IWorkspaceTrustManagementService,
		@IFileService private readonly files: IFileService,
		@IExtensionStorageService extensionStorage: IExtensionStorageService,
		@IWebviewViewService webviewViews: IWebviewViewService,
		@IAuxiliaryWindowService auxiliaryWindows: IAuxiliaryWindowService,
		@IContextMenuService contextMenu: IContextMenuService,
		@IHoverService hoverService: IHoverService,
		@IClipboardService clipboard: IClipboardService,
		@IUserDataProfilesService private readonly profiles: IUserDataProfilesService,
		@IStorageService storage: IStorageService,
		@IProductService product: IProductService,
		@IUpdateService updates: IUpdateService,
		@IQuickInputService quickInput: IQuickInputService,
		@IInstantiationService instantiation: IInstantiationService,
	) {
		super();
		this.cache = new StudioLibrarySnapshot(storage);
		this.unreadPreview = new StudioLaunchpadUnreadPreview(storage);
		this._register(storage.onWillSaveState(() => { this.rememberLibrary(); this.toolbarState(); }));
		this.chat = this._register(new StudioChatWindow(auxiliaryWindows, webviews, opener, native, contextMenu,
			(conversation, user) => this.openInbox(conversation, user).catch(error => { notifications.error(error); return false; }),
			(key, link, isCurrent) => this.openProjectLink(key, link, isCurrent)));
		// Read the extension's profile memento synchronously; native history still owns membership and ordering.
		const saved = extensionStorage.getExtensionState(workstationExtensionId, true)?.['studio.recentProjects'];
		if (Array.isArray(saved)) {
			for (const row of saved.slice(0, 50)) {
				if (typeof row?.uri === 'string' && typeof row.label === 'string' && Number.isFinite(row.lastOpened)) {
					this.savedProjects.set(row.uri, { name: row.label, lastOpened: row.lastOpened,
						artwork: row.artwork, distribution: row.distribution, projectId: row.projectId, version: row.version, entries: row.entries,
						description: row.description, projectName: row.projectName,
						projectType: ['bot', 'workflow', 'kanban'].includes(row.projectType) ? row.projectType : undefined,
						avatarUrl: typeof row.avatarUrl === 'string' && row.avatarUrl.startsWith('data:image/svg+xml,') ? row.avatarUrl : undefined });
				}
			}
		}
		const run = (action: Promise<unknown>) => { void action.catch(error => notifications.error(error)); };
		const storeFrame = new StudioLaunchpadStoreFrame((en, zh) => this.language.startsWith('zh') ? zh : en,
			() => run(commands.executeCommand('studio.openStoreInBrowser')), webviews, webviewViews);
		this.view = this._register(new StudioLaunchpadView(this.language, {
			open: () => run(this.openFolderInWorkbench()),
			workspace: () => run(dialogs.pickWorkspaceAndOpen({ forceNewWindow: true })),
			create: () => run(commands.executeCommand('studio.createProject')),
			botChats: { storage, instantiation, webviews, views: webviewViews, keys: contextKeys, localUri: p => p.uri.startsWith('file:') ? p.uri : undefined,
				openFolder: directory => run(this.openWorkingFolder(directory, opener)),
				workspace: (project, entryId, conversationId) => run(this.openChatWorkspace(project, entryId, conversationId)) },
			controlTransfer: (id, scope, action, source) => commands.executeCommand(source === 'server' ? 'studio.internalControlSourceDownload' : 'studio.internalControlProjectTransfer', id, scope, action).catch(error => notifications.error(error)),
			importLink: value => run(commands.executeCommand('studio.importProjectFromLink', value)),
			pickFolders: () => this.pickProjectsToImport(),
			addFolders: folders => run(this.importFolders(folders)),
			project: (project, entryId) => { if (!this.previewOpens.has(`${this.previewEpoch}:${project.uri}`)) { run(entryId === undefined && project.windowId !== undefined ? this.switchToProjectWindow(project) : this.openProject(project, { entryId })); } },
			openInNewWindow: project => { if (!this.previewOpens.has(`${this.previewEpoch}:${project.uri}`)) { run(this.openProject(project, { newWindow: true })); } },
			openPreview: (project, key) => this.openPreviewProject(project, key).catch(error => { notifications.error(error); }),
			runProject: (project, entryId) => { if (!this.previewOpens.has(`${this.previewEpoch}:${project.uri}`)) { run(this.openProject(project, { entryId })); } },
			mountBotManagement: (kind, project, entryId, modal) => mountStudioBotManagement(kind, { uri: project.uri, projectId: project.projectId, entryId, owner: this.account?.workspaceOwner ?? null }, modal, webviews, webviewViews, contextKeys),
			openBotCredentials: (project, entryId, modal) => {
				if (!project.uri.startsWith('file:')) { modal.fail(); return; }
				mountStudioCredentials(modal, key => commands.executeCommand('studio.internalOpenBotCredentials', { uri: project.uri, projectId: project.projectId, entryId }, this.account?.workspaceOwner ?? null, key));
			},
			remove: project => run(this.removeProject(project)),
			setPinned: (project, pinned) => {
				if (this.projectScopeReady()) { run(setLibraryPinned(commands, this.account?.workspaceOwner, project, project.uri, pinned)); }
			},
			reveal: project => run(native.showItemInFolder(project.managed ? project.path : URI.parse(project.uri).fsPath)),
			copyPath: project => run(clipboard.writeText(project.path)), contextMenu, hoverService,
			usage: projectUsageBridge(commands, clipboard, storage, () => this.account?.workspaceOwner),
			readRuntimeDependencies: projectRuntimeDependencyReader(commands),
			openProjectSchedules: (project, entryId) => run(commands.executeCommand('studio.internalOpenProjectSchedules', { uri: project.uri, entryId })),
			settings: () => run(commands.executeCommand('studio.openSettings', { section: 'account', target: 'user' })),
			cover: projectCoverReader(files),
			storeAvailable: () => !!this.start.state?.platform,
			readPublished: async ids => this.start.state?.platform ? commands.executeCommand('studio.internalReadPublishedProjects', ids) : undefined,
			rememberRemoteProjects: (owner, projects) => {
				const scope = this.previewScope, appearance = this.appearance;
				if (!validPreviewScope(scope) || scope.owner !== owner || owner === 'local' || appearance?.key !== scope.key) { return; }
				appearance.remoteRows = projects.map(p => ({ name: p.name, entryTypes: [...(p.entryTypes ?? [])] }));
				this.cache.writeAppearance(scope, this.language, appearance);
			},
			rememberPublished: (key, result, ids) => {
				const scope = this.previewScope, appearance = this.appearance;
				if (!validPreviewScope(scope) || scope.key !== key || appearance?.key !== key) { return; }
				this.cache.updateListings(scope, this.language, appearance, result, ids);
				if (this.startupHandoff.isScheduled() && (!this.builtinPending || this.preview?.builtins.length)) { this.revealLaunchpad(); }
			},
			publishedCover: async key => this.start.state?.platform ? commands.executeCommand('studio.internalReadPublishedArtwork', key) : undefined,
			readActivity: projects => commands.executeCommand<string[] | undefined>('studio.internalReadLibraryActivity', projects),
			detailActions: async (project, source) => {
				if (!this.start.state?.platform || !project.uri.startsWith('file:') || (project.missing && !project.managed)) { return []; }
				return commands.executeCommand<LibraryDetailAction[] | undefined>(source === 'local' ? 'studio.listFolderBotActions' : 'studio.listLibraryProjectActions', project);
			},
			runDetailAction: async (project, id) => {
				if (!this.start.state?.platform) { return; }
				try {
					if (['create-folder-bot', 'edit-folder-bot-profile', 'copy-folder-bot', 'export-folder-bot-template', 'import-folder-bot-template'].includes(id)) {
						const owner = this.account?.workspaceOwner;
						if (!this.projectScopeReady()) { return; }
						const local = await commands.executeCommand<{ workspace?: string } | undefined>('studio.runFolderBotAction', project.uri, id, owner ?? null);
						if (local?.workspace && !this._store.isDisposed && this.projectScopeReady() && owner === this.account?.workspaceOwner) {
							this.scheduleLibraryCategory();
							this.view.addProjects([local.workspace]);
						}
						return;
					}
					const result = await commands.executeCommand<{ chatUser?: string }>('studio.runLibraryProjectAction', project.uri, id);
					if (result?.chatUser) { await this.openInbox(undefined, result.chatUser, undefined, project.name); }
				} catch (error) { notifications.error(error); }
			},
			catalog: async request => { const page = await commands.executeCommand<CatalogPage>('studio.getLocalCatalog', request); if (!page) { throw new Error('Catalog unavailable'); } return page; },
			createExample: id => run(commands.executeCommand('studio.createExample', id)),
			profile: {
				contextMenu,
				signIn: () => run(commands.executeCommand('studio.launchpadSignIn')),
				retryConnection: () => run(commands.executeCommand('studio.refreshAccount')),
				inbox: (conversation, title) => run(this.openInbox(conversation, undefined, undefined, title)),
				social: async (query, includeDirectory) => {
					const [result, directory] = await Promise.all([
						commands.executeCommand<SocialResult>('studio.getSocialSnapshot', query),
						includeDirectory ? commands.executeCommand<LaunchpadDirectory>('studio.getLaunchpadDirectory').catch(() => undefined) : undefined,
					]);
					if (!result) { throw new Error('Social data unavailable'); }
					if ('unavailable' in result) { return directory ? { people: [], favorites: [], notices: [], directory } : result; }
					return { ...result, directory, directoryUnavailable: includeDirectory && !directory };
				},
				change: async action => { await commands.executeCommand('studio.changeSocial', action); this.queueNoticeRefresh(); },
				changeConversation: async action => {
					await commands.executeCommand('studio.changeLaunchpadConversation', action);
					this.refreshInbox.schedule(); this.view.refreshDirectory();
				},
				confirmRemoveFriend: async name => {
					const zh = this.language.startsWith('zh');
					const { response } = await this.view.message({ type: 'question', message: zh ? `从好友中移除「${name}」？` : `Remove “${name}” from your friends?`,
						buttons: zh ? ['移除好友', '取消'] : ['Remove friend', 'Cancel'], cancelId: 1, defaultId: 1, noLink: true });
					return response === 0;
				},
				chatUser: (user, title) => run(this.openInbox(undefined, user, undefined, title)),
				addContact: () => run(this.openInbox(undefined, undefined, 'add-contact')),
				createGroup: () => run(this.openInbox(undefined, undefined, 'create-group')),
				readNotice: id => run(this.notices.read(id)),
				readAllNotices: () => this.markAllNoticesRead(),
			},
		}, quickInput, commands, notifications, storeFrame, {
			version: product.studioVersion,
			openAbout: () => run(commands.executeCommand('studio.openSettings', { section: 'about', target: 'user' })),
			updater: product.updateUrl ? updates : undefined,
		}));
		this._register(Event.any(trust.onDidChangeTrustedFolders, trust.onDidChangeTrust)(() => this.view.closeBotModal()));
		const zh = this.language.startsWith('zh');
		this.settings = this._register(new StudioLaunchpadSettings(layout.mainContainer, (en, cn) => zh ? cn : en, () => this.showHome(), () => {
			this.view.closePicker();
			this.view.setVisible(false);
			this.start.setVisible('launchpad', false);
		}, message => { void this.view.message({ type: 'warning', message, buttons: [zh ? '确定' : 'OK'], noLink: true }); }, webviews, webviewViews));
		const repaintNotices = this._register(new RunOnceScheduler(() => this.paint(), 100));
		this._register(Event.debounce(notices.onDidChange, () => undefined, MicrotaskDelay)(() => {
			repaintNotices.schedule();
			void this.publishTrayNotifications();
		}));
		layout.mainContainer.append(this.view.element);
		const clearProjectDrop = () => this.view.setProjectDropActive(false);
		this._register(new DragAndDropObserver(this.view.element, {
			onDragOver: event => {
				const data = event.dataTransfer;
				if (!this.view.canDropProject || !data || !containsDragType(event, DataTransfers.FILES)) { return; }
				data.dropEffect = 'copy';
				this.view.setProjectDropActive(true);
			},
			onDragLeave: clearProjectDrop,
			onDragEnd: clearProjectDrop,
			onDrop: event => {
				clearProjectDrop();
				const data = event.dataTransfer;
				if (!this.view.canDropProject || !data || !containsDragType(event, DataTransfers.FILES)) { return; }
				event.preventDefault();
				event.stopPropagation();
				const paths = new Set(Array.from(data.files, file => webUtils.getPathForFile(file)).filter(Boolean));
				if (paths.size) { run(this.importFolders(Array.from(paths, path => URI.file(path)))); }
			},
		}));
		let lastBarHeight = 0;
		const resize = () => {
			const titlebar = layout.getContainer(mainWindow, Parts.TITLEBAR_PART);
			const root = layout.mainContainer;
			const height = titlebar?.offsetHeight || STUDIO_LAUNCHPAD_BAR_HEIGHT;
			if (height !== lastBarHeight) {
				lastBarHeight = height;
				root.style.setProperty('--studio-launchpad-bar', `${height}px`);
				try { mainWindow.sessionStorage.setItem('studio.launchpad.splashTop', String(height)); } catch { /* Optional layout hint. */ }
			}
			const width = (side: string) => titlebar?.querySelector<HTMLElement>(`.titlebar-${side} .window-controls-container`)?.getBoundingClientRect().width ?? 0;
			const right = width('right');
			const macInset = root.classList.contains('mac') && !root.classList.contains('fullscreen') && titlebar?.offsetHeight && !right ? 76 : 0;
			root.style.setProperty('--lp-controls-left', `${Math.max(width('left'), macInset)}px`);
			root.style.setProperty('--lp-controls-right', `${right}px`);
			root.classList.toggle('lp-no-native-bar', !titlebar?.offsetHeight);
		};
		resize();
		this._register(layout.onDidLayoutMainContainer(resize));
		this._register(addDisposableListener(mainWindow, 'keydown', event => this.view.shortcut(event), true));
		this._register(CommandsRegistry.registerCommand('studio.internalShowLaunchpad', () => this.showHome()));
		this._register(CommandsRegistry.registerCommand('studio.internalShowLaunchpadSettings', (_accessor, title: string) => this.settings.show(title, this.view.element.classList.contains('lp-pointer'))));
		this._register(CommandsRegistry.registerCommand('studio.internalCloseLaunchpadSettings', () => { if (this.settings.isOpen) { this.showHome(); } }));
		this._register(CommandsRegistry.registerCommand('studio.internalOpenLaunchpadInbox', () => { this.showHome(); this.view.showSocial('activity'); }));
		this._register(CommandsRegistry.registerCommand('studio.internalPrepareLaunchpadApp', (_accessor, key: string, app: LaunchpadApp) => this.chat.prepare(key, app)));
		this._register(CommandsRegistry.registerCommand('studio.internalShowLaunchpadApp', (_accessor, key: string, requestId: string, view: LaunchpadAppView) => Array.from(this.appRequests.values()).includes(requestId) && this.chat.show(key, view)));
		this._register(CommandsRegistry.registerCommand('studio.internalCloseLaunchpadApp', (_accessor, key: string) => this.chat.clear(key)));
		this._register(CommandsRegistry.registerCommand('studio.internalProjectTransfer', (_accessor, progress: ProjectTransfer, reveal?: boolean) => {
			const accepted = this.view.projectTransfer(progress, !!reveal);
			if (accepted && reveal) { this.showHome(); }
			return accepted;
		}));
		this._register(CommandsRegistry.registerCommand('studio.internalOpenStoreTab', () => { this.showHome(); this.view.select('store'); }));
		const socialChanged = () => this.refreshSocialState();
		ipcRenderer.on('vscode:studioSocialChanged', socialChanged);
		this._register(toDisposable(() => ipcRenderer.removeListener('vscode:studioSocialChanged', socialChanged)));
		this._register(CommandsRegistry.registerCommand('studio.internalLibraryProjectCategoryChanged', () => this.scheduleLibraryCategory()));
		this._register(CommandsRegistry.registerCommand('studio.internalForgetFolderBotWindow', (_accessor, uri: string) => this.workspaces.removeRecentlyOpened([URI.parse(uri)])));
		this._register(CommandsRegistry.registerCommand('studio.internalLaunchpadInboxChanged', (_accessor, reset?: boolean) => {
			++this.inboxRevision;
			if (reset && !this.account?.hasAccount) {
				this.inbox = undefined;
				this.paint();
			}
			this.refreshInbox.schedule();
			// The IM listener already debounces pushes. Don't wait on throttled timers in the hidden Launchpad.
			void this.readImTrayNotices();
			this.view.refreshDirectory();
		}));
		const onTrayNotificationAction = async (_event: unknown, requestId: unknown, scope: unknown, action: unknown) => {
			if (typeof requestId !== 'string') { return; }
			let success = false;
			try {
				if (scope === this.trayScope && !this._store.isDisposed && (action === 'markAllRead' || action === 'clearRead')) {
					if (action === 'markAllRead') { await this.markAllNoticesRead(true); }
					else { await this.clearReadNotices(); }
					success = scope === this.trayScope && !this._store.isDisposed;
				}
			} catch { /* The tray reports a retryable error without generating another notification. */ }
			await native.finishStudioTrayNotificationAction(requestId, success).catch(() => undefined);
		};
		ipcRenderer.on('vscode:studioTrayNotificationAction', onTrayNotificationAction);
		this._register(toDisposable(() => ipcRenderer.removeListener('vscode:studioTrayNotificationAction', onTrayNotificationAction)));
		let platform: boolean | undefined, accountRevision = 0, hintRevision = 0;
		const setPreview = (hint?: LibraryPreviewScope | null, repaint = true) => {
			if (this._store.isDisposed) { return; }
			const scope = validPreviewScope(hint) ? hint : undefined;
			const changed = scope?.key !== this.previewScope?.key;
			if (changed) {
				if (this.previewScope) { ++this.noticeRevision; this.socialUnread = undefined; }
				++this.previewEpoch;
				++this.libraryCategoryRevision;
				this.libraryCategory = undefined;
				this.blockedOwner = scope ? undefined : this.previewScope?.owner;
				this.latestLibrary = undefined;
				this.preview = scope && this.cache.read(scope);
				if (scope && this.preview) {
					// Older snapshots could contain bare workspace names saved before the catalogue arrived.
					const roots = [...this.workspaceRoots(scope.owner)];
					this.preview.recent = this.preview.recent.filter(p => p.managed || !this.isManagedWorkspace(p, roots));
				}
				this.appearance = scope && this.cache.readAppearance(scope, this.language);
				this.unreadPreview.select(scope);
			}
			this.previewScope = scope;
			if (changed && scope && scope.owner === this.account?.workspaceOwner) { this.scheduleLibraryCategory(); this.queueNoticeRefresh(); }
			if (repaint) { this.paint(); }
		};
		this._register(CommandsRegistry.registerCommand('studio.internalSetLibraryPreviewScope', (_accessor, hint?: LibraryPreviewScope) => { ++hintRevision; setPreview(hint); }));
		const initialHint = hintRevision;
		void commands.executeCommand<LibraryPreviewScope>('studio.internalGetLibraryPreviewScope').then(hint => {
			if (initialHint === hintRevision) { setPreview(hint); }
		}, () => undefined);
		const setAccount = (state?: LaunchpadMenuAccount) => {
			// A real account transition wins even if a previous local-session read is in flight.
			if (state && this.previewScope && ((state.scopeKey && state.scopeKey !== this.previewScope.owner) ||
				(state.status === 'expired' || state.status === 'signed-out' && (!this.start.state?.workspaceRestoring || this.account?.hasAccount)) && this.previewScope.owner !== 'local')) {
				++hintRevision; setPreview(undefined, false);
			}
			const account = launchpadAccount(state);
			const workspaceChanged = account?.workspaceOwner !== this.account?.workspaceOwner;
			const scopeChanged = account?.scopeKey !== this.account?.scopeKey || !!account?.signedIn !== !!this.account?.signedIn;
			if (scopeChanged) {
				this.appRequests.clear(); this.view.setInboxActionBusy('add-contact', false); this.view.setInboxActionBusy('create-group', false);
				++this.noticeRevision; this.socialUnread = undefined; this.socialTrayNotices = [];
				++this.imTrayRevision; this.imTrayNotices = undefined;
				this.trayScope = generateUuid();
				++this.inboxRevision; this.inbox = undefined; this.refreshInbox.schedule();
				this.libraryCategory = undefined;
			}
			this.account = account;
			if (workspaceChanged) {
				++this.windowRevision; ++this.libraryCategoryRevision; this.hasProjectSnapshot = false;
				this.recent = []; this.libraryExtras = undefined; this.managedWorkspaceRoots = undefined;
				this.builtinProjects = undefined; this.builtinPending = true; this.missing.clear(); this.savedProjects.clear();
				this.refreshProjects.schedule();
				this.refreshBuiltins.schedule();
			}
			if (scopeChanged) {
				this.scheduleLibraryCategory();
				void this.publishTrayNotifications();
				void this.readImTrayNotices();
				this.queueNoticeRefresh();
			}
		};
		this._register(commands.onDidExecuteCommand(({ commandId, args }) => {
			if (commandId === 'studio.internalUpdateAccountMenuState' && platform !== undefined) {
				++accountRevision;
				setAccount(args[0] as LaunchpadMenuAccount);
				this.paint();
			}
		}));
		const updateStart = () => {
			if (start.state && !this.builtinProjects && !this.refreshBuiltins.isScheduled()) { this.refreshBuiltins.schedule(); }
			this.scheduleLibraryCategory();
			if (start.state && platform !== !!start.state.platform) {
				platform = !!start.state?.platform;
				const revision = ++accountRevision;
				setAccount();
				void commands.executeCommand<LaunchpadMenuAccount>('studio.internalGetAccountMenuState').then(state => {
					if (revision === accountRevision && !this._store.isDisposed) { setAccount(state); this.paint(); }
				}, () => undefined);
				this.refreshInbox.schedule();
			}
			this.paint();
		};
		this._register(start.onDidChange(updateStart));
		const repaintStatus = this._register(new RunOnceScheduler(() => this.paint(), 80));
		this._register(native.onDidChangeWindowDirty(({ windowId, dirty }) => {
			this.editsSinceSnapshot.set(windowId, dirty);
			const project = this.windows.find(row => row.windowId === windowId);
			if (project && project.dirty !== dirty) {
				project.dirty = dirty;
				repaintStatus.schedule();
			}
		}));
		const changed = () => { ++this.windowRevision; this.refreshProjects.schedule(); };
		ipcRenderer.on('vscode:studioProjectWindowsChanged', changed);
		this._register(toDisposable(() => ipcRenderer.removeListener('vscode:studioProjectWindowsChanged', changed)));
		this._register(workspaces.onDidChangeRecentlyOpened(changed));
		this._register(addDisposableListener(mainWindow, 'focus', () => { changed(); this.refreshInbox.schedule(); this.refreshSocialState(); }));
		const poll = mainWindow.setInterval(() => this.refreshSocialState(), 60_000);
		this._register(toDisposable(() => { ++this.noticeRevision; mainWindow.clearInterval(poll); }));
		const activityPoll = mainWindow.setInterval(() => this.view.refreshLibraryActivity(), 1000);
		this._register(toDisposable(() => mainWindow.clearInterval(activityPoll)));
		const inboxPoll = mainWindow.setInterval(() => this.notices.refresh(), 5_000);
		this._register(toDisposable(() => mainWindow.clearInterval(inboxPoll)));
		this._register(addDisposableListener(document, 'visibilitychange', () => {
			if (document.hidden) { clearProjectDrop(); }
			this.updateStartVisibility();
			if (!document.hidden) { changed(); this.refreshInbox.schedule(); this.refreshSocialState(); if (!this.refreshBuiltins.isScheduled()) { this.refreshBuiltins.schedule(); } }
		}));
		// The resident window never becomes an editor, including while an app is opening or closing.
		const parts = Array.from(layout.mainContainer.querySelectorAll<HTMLElement>('.part:not(.titlebar)')).filter(part => !part.inert);
		for (const part of parts) { part.inert = true; }
		this._register(toDisposable(() => {
			++this.windowRevision; ++this.inboxRevision; ++this.libraryCategoryRevision; ++this.imTrayRevision; ++this.noticeRevision;
			this.appRequests.clear();
			this.start.setVisible('launchpad', false);
			for (const part of parts) { part.inert = false; }
			this.view.element.remove();
		}));
		// Hand off once. Fast local restore gets a coherent first frame; slow or offline starts keep the normal interactive shell.
		this.startupHandoff.schedule();
		this.showHome();
		updateStart();
		run(this.readProjects());
	}

	private revealLaunchpad(): void {
		this.startupHandoff.cancel();
		const doc = mainWindow.document;
		removeStudioLaunchpadSplash(doc);
		if (doc.hasFocus() && doc.activeElement === doc.body && !this.view.element.hidden) { this.view.element.focus({ preventScroll: true }); }
	}

	private rememberLibrary(): void {
		const latest = this.latestLibrary;
		this.latestLibrary = undefined;
		if (latest && latest.scope.key === this.previewScope?.key) {
			this.cache.write(latest.scope, latest.data.recent, latest.data.builtins);
			this.preview = this.cache.read(latest.scope);
		}
	}

	override dispose(): void {
		++this.previewEpoch; this.scopeChange.fire(); this.rememberLibrary();
		super.dispose();
	}

	private async openPreviewProject(display: LaunchpadProject, expectedScope?: string): Promise<void> {
		const scope = this.previewScope, epoch = this.previewEpoch;
		const card = this.presentedPreview.get(display.uri);
		if (!validPreviewScope(scope) || scope.key !== expectedScope || !card) { return; }
		const current = () => epoch === this.previewEpoch && !this._store.isDisposed && validPreviewScope(this.previewScope);
		const ready = () => this.projectScopeReady() && this.account?.workspaceOwner === scope.owner;
		const key = `${epoch}:${card.uri}`;
		if (this.previewOpens.has(key)) { return; }
		this.previewOpens.add(key);
		try {
			// Wait only for verified identity, never for the all-project or native-window scan.
			const settled = () => ready() || !current() || this.projectScopeReady() && !!this.account?.workspaceOwner;
			if (!settled()) {
				const wait = Event.toPromise(Event.filter(this.scopeChange.event, settled));
				await raceTimeout(wait, 30_000, () => wait.cancel());
			}
			if (!current()) { return; }
			if (!ready()) { throw new Error(this.language.startsWith('zh') ? '暂时无法确认项目所属账号，请稍后重试。' : 'Could not verify the project account. Try again shortly.'); }
			if (card.managed) { await this.openProject(card, { current }); return; }
			if (card.kind === 'workspace') {
				const uri = URI.parse(card.uri), roots = await this.readManagedWorkspaceRoots();
				if (!current() || !ready() || roots.some(root => extUriBiasedIgnorePathCase.isEqualOrParent(uri, root))) { return; }
			}
			const project = await this.commands.executeCommand<LaunchpadProject | null | undefined>('studio.internalResolveLibraryPreviewProject', scope.owner, card.uri, !!card.builtin);
			if (!current() || !ready()) { return; }
			if (project?.uri === card.uri) { await this.openProject(project, { current }); }
			else if (project === null && this.preview) {
				this.preview = { recent: this.preview.recent.filter(p => p.uri !== card.uri), builtins: this.preview.builtins.filter(p => p.uri !== card.uri) };
				this.latestLibrary = undefined;
				this.cache.write(scope, this.preview.recent, this.preview.builtins);
				this.paint(); this.refreshProjects.schedule();
			}
		} finally { this.previewOpens.delete(key); }
	}

	private showHome(): void {
		const fromSettings = this.settings.isOpen;
		this.settings.close();
		this.view.closePicker();
		this.view.setVisible(true);
		this.updateStartVisibility();
		if (fromSettings) { this.view.focusSettings(); }
		else { this.view.element.focus({ preventScroll: true }); }
		this.refreshInbox.schedule();
		this.refreshSocialState();
	}

	private updateStartVisibility(): void {
		const visible = !document.hidden && !this.view.element.hidden;
		const activation = this.start.setVisible('launchpad', visible);
		if (visible && !this.start.state && !this.startVisibilitySettled && activation) {
			void activation.then(() => {
				if (this._store.isDisposed) { return; }
				this.startVisibilitySettled = true;
				if (!this.start.state) { this.paint(); }
			});
		}
	}

	private projectScopeReady(): boolean {
		return isStudioProjectScopeReady(this.start.state, this.account?.workspaceOwner, this.startVisibilitySettled);
	}

	private refreshSocialState(): void {
		this.notices.refresh();
		if (!this.account?.signedIn) { return; }
		this.queueNoticeRefresh();
		if (!document.hidden && !this.view.element.hidden) { this.view.refreshSocial(); }
	}

	private queueNoticeRefresh(): void {
		// Hidden renderers throttle timers; coalesce concurrent refreshes without waiting on one.
		if (this.account?.signedIn && !this._store.isDisposed) { void this.noticeReads.queue(() => this.readNotices()); }
	}

	private async openInbox(conversation?: string, user?: string, action?: InboxAction, title?: string): Promise<boolean> {
		const target = conversation ? `conversation:${conversation}` : user ? `user:${user}` : action;
		if (!target || this.appRequests.has(target)) { return false; }
		const id = generateUuid();
		this.appRequests.set(target, id);
		this.view.closePicker();
		const zh = this.language.startsWith('zh');
		if (action) {
			this.view.setInboxActionBusy(action, true);
			title = action === 'add-contact' ? (zh ? '添加好友' : 'Add friend') : (zh ? '发起群聊' : 'Start a group chat');
		}
		try {
			let reason: string | undefined; let opened = false;
			try {
				const result = await this.commands.executeCommand<string | true>('studio.openLaunchpadInbox', id, conversation, user, action, title);
				opened = result === true; reason = typeof result === 'string' ? result : undefined;
			} catch { /* An unavailable extension or webview gets the same modal, never an editor fallback. */ }
			if (!opened && id === this.appRequests.get(target)) {
				await this.view.message({ type: 'warning', message: zh ? '无法打开 IM' : 'Could not open IM', detail: reason,
					buttons: [zh ? '确定' : 'OK'], noLink: true });
			}
			return opened && id === this.appRequests.get(target);
		} finally {
			if (id === this.appRequests.get(target)) {
				this.appRequests.delete(target);
				if (action) { this.view.setInboxActionBusy(action, false); }
			}
		}
	}

	private async openFolderInWorkbench(): Promise<void> {
		if (!this.projectScopeReady()) { return; }
		const owner = this.account?.workspaceOwner;
		const [folder] = await this.dialogs.showOpenDialog({ title: this.language.startsWith('zh') ? '打开文件夹' : 'Open folder',
			canSelectFolders: true, canSelectFiles: false, canSelectMany: false, availableFileSystems: [Schemas.file] }) ?? [];
		if (folder && !this._store.isDisposed && owner === this.account?.workspaceOwner) { await this.importFolders([folder]); }
	}

	private async pickProjectsToImport(): Promise<URI[] | undefined> {
		if (!this.projectScopeReady()) { return; }
		const owner = this.account?.workspaceOwner;
		const zh = this.language.startsWith('zh');
		const uris = await this.dialogs.showOpenDialog({ title: zh ? '导入项目' : 'Import project', openLabel: zh ? '添加' : 'Add',
			canSelectFolders: true, canSelectFiles: false, canSelectMany: true, availableFileSystems: [Schemas.file] });
		if (uris?.length && !this._store.isDisposed && owner === this.account?.workspaceOwner) { return uris; }
		return undefined;
	}

	private async importFolders(uris: URI[]): Promise<void> {
		if (!this.projectScopeReady()) { return; }
		const owner = this.account?.workspaceOwner;
		const folders = (await Promise.all(uris.map(async uri => {
			try {
				return (await this.files.stat(uri)).isDirectory ? { folderUri: uri } : undefined;
			} catch {
				return undefined; // The folder may have moved since the picker or drop.
			}
		}))).filter(folder => folder !== undefined);
		if (this._store.isDisposed || !this.projectScopeReady() || owner !== this.account?.workspaceOwner) { return; }
		if (folders.length) {
			if (owner) {
				if (!await this.commands.executeCommand<boolean>('studio.internalEditWorkspaceHistory', owner, 'import', folders.map(({ folderUri }) => folderUri.toString()))) { return; }
			} else { await this.workspaces.addRecentlyOpened(folders); }
			if (this._store.isDisposed || owner !== this.account?.workspaceOwner) { return; }
			for (const { folderUri } of folders) { this.missing.delete(folderUri.toString()); }
			this.paint();
			this.view.addProjects(folders.map(({ folderUri }) => folderUri.toString()));
		} else {
			const zh = this.language.startsWith('zh');
			await this.view.message({ type: 'warning', message: zh ? '没有可导入的项目文件夹' : 'No project folders could be imported',
				buttons: [zh ? '确定' : 'OK'], noLink: true });
		}
	}

	private async openProjectLink(key: string, link: string, isCurrent: () => boolean): Promise<boolean> {
		const target = await this.commands.executeCommand<{ uri: string; conversationId: string; managed?: boolean } | undefined>('studio.internalResolveHostedProjectLink', key, link);
		if (!target || !isCurrent() || this._store.isDisposed) { return false; }
		const uri = URI.parse(target.uri);
		if (uri.scheme !== 'file' || uri.query || uri.fragment || target.managed && !uri.path.endsWith('.code-workspace')) { return false; }
		if (target.managed) {
			await this.openManagedWorkspace(target.uri, { conversationId: target.conversationId });
		} else {
			await this.openProject({ uri: target.uri, kind: 'folder', path: uri.fsPath, name: uri.path.split('/').pop() || '' }, { conversationId: target.conversationId });
		}
		return true;
	}

	private async openWorkingFolder(directory: string, opener: IOpenerService): Promise<void> {
		if (!this.projectScopeReady()) { return; }
		const owner = this.account?.workspaceOwner;
		const uri = URI.file(directory);
		const stat = await this.files.stat(uri).catch(() => undefined);
		if (this._store.isDisposed || !this.projectScopeReady() || owner !== this.account?.workspaceOwner) { return; }
		if (!stat?.isDirectory || !await opener.open(uri, { openExternal: true })) {
			throw new Error(this.language.startsWith('zh') ? '无法打开工作文件夹。' : 'Unable to open the working folder.');
		}
	}

	private async openChatWorkspace(project: LaunchpadProject, entryId?: string, conversationId?: string): Promise<void> {
		if (!this.projectScopeReady()) { return; }
		const owner = this.account?.workspaceOwner;
		const current = () => !this._store.isDisposed && this.projectScopeReady() && owner === this.account?.workspaceOwner;
		if (await this.native.focusStudioProjectWindow(URI.parse(project.uri), owner, project.windowId, conversationId ? { entryId, conversationId } : undefined) || !current()) { return; }
		await this.openProject(project, { entryId, conversationId, current });
	}

	private async switchToProjectWindow(project: LaunchpadProject): Promise<void> {
		if (!this.projectScopeReady()) { return; }
		if (!await this.native.focusStudioProjectWindow(URI.parse(project.uri), this.account?.workspaceOwner, project.windowId) && !this._store.isDisposed) {
			this.refreshProjects.schedule();
		}
	}

	private async openProject(project: LaunchpadProject, options: ProjectOpenOptions = {}): Promise<void> {
		const { entryId, conversationId, current = () => true, newWindow } = options;
		if (!current() || !this.projectScopeReady()) { return; }
		const owner = this.account?.workspaceOwner;
		if (project.builtin) {
			await this.openBuiltinProject(project, options);
			return;
		}
		if (project.managed) {
			const result = await this.commands.executeCommand<{ workspace?: string } | undefined>('studio.runFolderBotAction', project.uri, 'open-folder-bot', owner);
			if (current() && result?.workspace && owner === this.account?.workspaceOwner && this.projectScopeReady()) { await this.openManagedWorkspace(result.workspace, options); }
			return;
		}
		const uri = URI.parse(project.uri);
		if (uri.scheme === 'file') {
			let present: boolean;
			try { const stat = await this.files.stat(uri); present = project.kind === 'folder' ? stat.isDirectory : stat.isFile; }
			catch (error) { if (!(error instanceof Error) || toFileOperationResult(error) !== FileOperationResult.FILE_NOT_FOUND) { throw error; } present = false; }
			if (!current() || owner !== this.account?.workspaceOwner) { return; }
			if (!present) { await this.locateProject(project, current); return; }
		}
		let distribution = project.distribution;
		if (!conversationId && !distribution && !project.artwork && project.kind === 'folder') {
			// A click can arrive before the asynchronous library scan populates this row.
			const [metadata] = await this.commands.executeCommand<LaunchpadProjectMetadata[]>('studio.internalDetectProjectTypes', [project.uri]).catch(() => []) ?? [];
			distribution = metadata?.distribution;
		}
		if (!current() || this._store.isDisposed || owner !== this.account?.workspaceOwner || !this.projectScopeReady()) { return; }
		const runEntry = project.kind === 'folder' && (!!distribution || entryId !== undefined || !!conversationId);
		if (!runEntry && !newWindow) {
			if (await this.native.focusStudioProjectWindow(uri, owner, project.windowId)) { return; }
			if (!current() || this._store.isDisposed || owner !== this.account?.workspaceOwner || !this.projectScopeReady()) { return; }
		}
		this.missing.delete(project.uri);
		await this.native.openWindow([project.kind === 'workspace' ? { workspaceUri: uri } : { folderUri: uri }], {
			forceNewWindow: true, studioNewProjectWindow: newWindow, noRecentEntry: !!owner, ...(runEntry ? { studioProjectEntry: { entryId, conversationId } } : {}),
		});
	}

	private async openBuiltinProject(project: LaunchpadProject, { entryId, conversationId, current = () => true, newWindow }: ProjectOpenOptions): Promise<void> {
		if (this.openingBuiltins.has(project.uri)) { return; }
		this.openingBuiltins.add(project.uri);
		const owner = this.account?.workspaceOwner;
		try {
			const uri = URI.parse(project.uri);
			const read = (name: string) => this.files.readFile(URI.joinPath(uri, name), { limits: { size: 2_000_000 } }).then(file => file.value.toString());
			const release = await Promise.all([read('steamharness.json'), read('steamharness.release.json')])
				.then(([declaration, manifest]) => parseStudioReleaseProject(project.uri, declaration, manifest, this.language), () => undefined);
			if (!current() || this._store.isDisposed || owner !== this.account?.workspaceOwner || !this.projectScopeReady()) { return; }
			if (!release) { throw new Error(this.language.startsWith('zh') ? '内置项目的发行文件不可用，请重新构建或修复 Studio。' : 'The built-in project release is unavailable. Rebuild or repair Studio.'); }
			if (!newWindow && entryId === undefined && await this.native.focusStudioProjectWindow(uri, owner)) { return; }
			if (!current() || this._store.isDisposed || owner !== this.account?.workspaceOwner || !this.projectScopeReady()) { return; }
			await this.native.openWindow([{ folderUri: uri }], { forceNewWindow: true, studioNewProjectWindow: newWindow, noRecentEntry: true, studioProjectEntry: { entryId, conversationId } });
		} finally { this.openingBuiltins.delete(project.uri); }
	}

	private async openManagedWorkspace(value: string, { conversationId, current = () => true, newWindow }: ProjectOpenOptions = {}): Promise<void> {
		const uri = URI.parse(value);
		if (uri.scheme !== 'file' || uri.query || uri.fragment || !uri.path.endsWith('.code-workspace') || this.openingManaged.has(value)) { return; }
		this.openingManaged.add(value);
		const owner = this.account?.workspaceOwner;
		try {
			if (conversationId) {
				await this.native.openWindow([{ workspaceUri: uri }], { forceNewWindow: true, studioProjectEntry: { conversationId } });
				return;
			}
			if (!this.projectScopeReady() || !newWindow && await this.native.focusStudioProjectWindow(uri, owner)) { return; }
			if (!current() || this._store.isDisposed || owner !== this.account?.workspaceOwner || !this.projectScopeReady()) { return; }
			await this.native.openWindow([{ workspaceUri: uri }], { forceNewWindow: true, studioNewProjectWindow: newWindow });
		} finally { this.openingManaged.delete(value); }
	}

	private async removeProject(project: LaunchpadProject): Promise<void> {
		if (project.builtin || this.builtinWorkspaceUris.has(project.uri) || this.builtinProjects?.some(row => row.uri === project.uri)) { return; }
		if (project.managed) { await this.commands.executeCommand('studio.runFolderBotAction', project.uri, 'remove-folder-bot'); return; }
		const owner = this.account?.workspaceOwner;
		const zh = this.language.startsWith('zh');
		const { response } = await this.view.message({ type: 'question', message: zh ? `移除「${project.name}」的打开记录？` : `Remove “${project.name}” from open history?`,
			detail: zh ? '仅移除记录，不会删除本机文件。' : 'This removes only the history entry, not the files on disk.',
			buttons: zh ? ['移除记录', '取消'] : ['Remove record', 'Cancel'], cancelId: 1, defaultId: 1, noLink: true });
		if (response === 0 && owner === this.account?.workspaceOwner) { await this.removeHistory(project.uri, owner); }
	}

	private async removeHistory(uri: string, owner: string | undefined): Promise<void> {
		if (owner || this.start.state?.recent.some(row => row.uri === uri)) {
			await this.commands.executeCommand('studio.internalEditWorkspaceHistory', owner ?? null, 'remove', [uri]);
		}
		if (!owner && owner === this.account?.workspaceOwner) { await this.workspaces.removeRecentlyOpened([URI.parse(uri)]); }
	}

	private async locateProject(project: LaunchpadProject, current = () => true): Promise<void> {
		const owner = this.account?.workspaceOwner;
		const zh = this.language.startsWith('zh');
		this.missing.add(project.uri); this.paint();
		const { response } = await this.view.message({ type: 'warning', message: zh ? '找不到项目' : 'Project not found', detail: project.path,
			buttons: zh ? ['重新定位…', '移除打开记录…', '取消'] : ['Locate…', 'Remove record…', 'Cancel'], cancelId: 2, noLink: true });
		if (!current() || owner !== this.account?.workspaceOwner) { return; }
		if (response === 1) { await this.removeProject(project); return; }
		if (response !== 0) { return; }
		const folder = project.kind === 'folder';
		const [uri] = await this.dialogs.showOpenDialog({ title: zh ? '重新定位项目' : 'Locate project', canSelectFolders: folder, canSelectFiles: !folder,
			canSelectMany: false, filters: folder ? undefined : [{ name: zh ? '工作区' : 'Workspace', extensions: ['code-workspace'] }] }) ?? [];
		if (!current() || !uri || owner !== this.account?.workspaceOwner) { return; }
		await this.native.openWindow([folder ? { folderUri: uri } : { workspaceUri: uri }], { forceNewWindow: true, noRecentEntry: !!owner });
		this.missing.delete(project.uri);
		if (current() && owner === this.account?.workspaceOwner && uri.toString() !== project.uri) {
			if (project.pinnedAt && !await setLibraryPinned(this.commands, owner, { ...project, name: basenameOrAuthority(uri) }, uri.toString(), true, project.uri)) { return; }
			if (current() && owner === this.account?.workspaceOwner) { await this.removeHistory(project.uri, owner); }
		}
	}

	private workspaceRoots(owner = this.account?.workspaceOwner ?? 'local'): ResourceSet {
		const roots = new ResourceSet(uri => extUriBiasedIgnorePathCase.getComparisonKey(uri));
		if (owner === 'local' || /^[a-f0-9]{64}$/.test(owner)) { roots.add(URI.joinPath(this.environment.userHome, '.steamharness', 'accounts', owner, 'folder-bots')); }
		for (const profile of this.profiles.profiles) {
			roots.add(URI.joinPath(profile.globalStorageHome.with({ scheme: Schemas.file }), workstationExtensionId));
		}
		return roots;
	}

	private isManagedWorkspace(row: LaunchpadProject, roots: URI[]): boolean {
		if (row.kind !== 'workspace') { return false; }
		const uri = URI.parse(row.uri);
		return roots.some(root => extUriBiasedIgnorePathCase.isEqualOrParent(uri, root));
	}

	private async readManagedWorkspaceRoots(): Promise<URI[]> {
		const roots = this.workspaceRoots();
		// Generated workspaces can use canonical paths even when the profile uses an alias.
		const canonical = await Promise.all([...roots].map(root => this.files.realpath(root).catch(() => undefined)));
		for (const root of canonical) {
			if (root) { roots.add(URI.file(root.fsPath)); }
		}
		return [...roots];
	}

	private async readProjects(): Promise<void> {
		const revision = ++this.windowRevision;
		const owner = this.account?.workspaceOwner;
		// An edit/save can arrive after getWindows takes its snapshot but before history returns.
		this.editsSinceSnapshot.clear();
		const [windows, recent, managedRoots] = await Promise.all([
			this.native.getWindows({ includeAuxiliaryWindows: false }), owner ? undefined : this.workspaces.getRecentlyOpened(), this.readManagedWorkspaceRoots(),
		]);
		if (this.windowRevision !== revision) { return; }
		const builtinUris = new Set<string>();
		const accounts = URI.joinPath(this.environment.userHome, '.steamharness', 'accounts');
		const project = (raw: URI, kind: LaunchpadProject['kind'], label?: string): LaunchpadProject => {
			const uri = URI.revive(raw);
			const key = uri.toString();
			if (kind === 'folder' && /^(?:local|[a-f0-9]{64})\/projects\/[a-f0-9-]{36}\/builds\/[a-f0-9]{24}(?:\/project)?$/.test(extUriBiasedIgnorePathCase.relativePath(accounts, uri) ?? '')) {
				builtinUris.add(key);
			}
			return { kind, uri: key, name: label || basenameOrAuthority(uri), path: uri.scheme === Schemas.file ? uri.fsPath : uri.toString(true) };
		};
		this.windows = windows.flatMap(window => {
			const dirty = this.editsSinceSnapshot.get(window.id) ?? window.dirty;
			const windowState = { windowId: window.id, dirty, studioWorkspaceOwner: window.studioWorkspaceOwner };
			if (isSingleFolderWorkspaceIdentifier(window.workspace)) {
				return [{ ...project(window.workspace.uri, 'folder'), ...windowState }];
			}
			return isWorkspaceIdentifier(window.workspace) ? [{ ...project(window.workspace.configPath, 'workspace'), ...windowState }] : [];
		});
		this.recent = recent?.workspaces.map(row => isRecentFolder(row) ? project(row.folderUri, 'folder', row.label) : project(row.workspace.configPath, 'workspace', row.label)) ?? [];
		this.managedWorkspaceRoots = managedRoots;
		this.builtinWorkspaceUris = builtinUris;
		this.hasProjectSnapshot = true;
		const scopedWindows = this.windows.filter(window => window.studioWorkspaceOwner === owner);
		const members = new Set([...this.recent, ...scopedWindows].map(row => row.uri));
		for (const uri of this.savedProjects.keys()) { if (!members.has(uri)) { this.savedProjects.delete(uri); } }
		for (const uri of this.missing) { if (!this.projectHistory().some(row => row.uri === uri)) { this.missing.delete(uri); } }
		this.scheduleLibraryCategory();
		this.paint();
		const known = new Set(this.start.state?.recent.filter(p => p.artwork).map(p => p.uri));
		const others = owner ? [] : [...new Set([...this.recent, ...scopedWindows].filter(p => p.kind === 'folder' && !known.has(p.uri)).map(p => p.uri))];
		if (others.length) {
			const rows = await this.commands.executeCommand<(LaunchpadProjectMetadata & { uri: string })[]>('studio.internalDetectProjectTypes', others).catch(() => undefined);
			if (revision === this.windowRevision && rows) { for (const { uri, ...metadata } of rows) { this.savedProjects.set(uri, { ...this.savedProjects.get(uri), ...metadata }); } this.paint(); }
		}
	}

	private scheduleLibraryCategory(): void {
		++this.libraryCategoryRevision;
		// Resolve parent aliases against the first native snapshot before showing managed projects.
		if (this.hasProjectSnapshot && this.start.state?.platform && this.projectScopeReady()) { this.refreshLibraryCategory.schedule(this.libraryExtras ? undefined : 0); }
		else { this.refreshLibraryCategory.cancel(); }
	}

	private async readBuiltins(): Promise<void> {
		await this.builtinReads.queue(async () => {
			const owner = this.account?.workspaceOwner, epoch = this.previewEpoch;
			const result = await this.commands.executeCommand<BuiltinLibrary | undefined>('studio.internalListBuiltinProjects').catch(() => undefined);
			if (!result || this._store.isDisposed || owner !== this.account?.workspaceOwner || epoch !== this.previewEpoch) { return; }
			const pendingChanged = this.builtinPending !== !!result.pending;
			this.builtinPending = !!result.pending;
			const projects = result.projects.filter(p => p.kind === 'folder' && p.distribution === 'release' && p.uri.startsWith('file:'))
				.map(p => ({ ...p, builtin: true as const }));
			if (pendingChanged || JSON.stringify(projects) !== JSON.stringify(this.builtinProjects)) { this.builtinProjects = projects; this.paint(); }
			if (result.pending && !document.hidden) { this.refreshBuiltins.schedule(1500); }
		});
	}

	private async readLibraryProducts(): Promise<void> {
		const revision = this.libraryCategoryRevision;
		const history = this.projectHistory();
		const windows = this.windows.filter(window => window.studioWorkspaceOwner === this.account?.workspaceOwner);
		const folders = [...new Set([...history, ...windows].filter(p => p.kind === 'folder' && p.uri.startsWith('file:')).map(p => p.uri))];
		const extra = await this.commands.executeCommand<LibraryExtras>('studio.listLibraryExtraProjects', folders, this.account?.workspaceOwner).catch(() => undefined);
		if (revision !== this.libraryCategoryRevision) { return; }
		if (extra && JSON.stringify(extra) !== JSON.stringify(this.libraryExtras)) { this.libraryExtras = extra; this.paint(); }
		if (!this.account?.signedIn) { return; }
		const uris = [...new Set([...folders, ...(this.libraryExtras?.projects ?? []).map(p => p.uri).filter(uri => uri.startsWith('file:'))])];
		const category = await this.commands.executeCommand<LibraryProjectCategory | null | undefined>('studio.getLibraryProjectCategory', uris).catch(() => undefined);
		// Undefined means temporarily unavailable; null explicitly removes the optional category.
		if (revision !== this.libraryCategoryRevision || category === undefined) { return; }
		const scope = this.previewScope, appearance = this.appearance;
		const labelChanged = validPreviewScope(scope) && scope.owner === this.account.workspaceOwner && appearance?.key === scope.key && appearance.categoryLabel !== category?.label;
		if (labelChanged) {
			appearance.categoryLabel = category?.label;
			this.cache.writeAppearance(scope, this.language, appearance);
		}
		if (labelChanged || JSON.stringify(category ?? undefined) !== JSON.stringify(this.libraryCategory)) {
			this.libraryCategory = category ?? undefined;
			this.paint();
		}
	}

	private async readInbox(): Promise<void> {
		if (document.hidden || this.view.element.hidden || !this.start.state?.platform || !this.account?.signedIn) { return; }
		const revision = ++this.inboxRevision;
		try {
			const inbox = await this.commands.executeCommand<LaunchpadInbox>('studio.getLaunchpadInbox');
			if (revision === this.inboxRevision && inbox) { this.inbox = (inbox.connection === 'offline' || inbox.connection === 'connecting') && this.account?.hasAccount && this.inbox?.items.length ? { ...inbox, items: this.inbox.items } : inbox; this.paint(); }
		} catch {
			if (revision === this.inboxRevision) {
				this.inbox = { connection: 'offline', message: this.language.startsWith('zh') ? '暂时无法读取最近会话。' : 'Recent chats are unavailable.', items: this.account?.hasAccount ? this.inbox?.items ?? [] : [] };
				this.paint();
			}
		}
	}
	private async readNotices(): Promise<void> {
		const account = this.account?.signedIn ? this.account.scopeKey : undefined;
		if (!account) { return; }
		const revision = ++this.noticeRevision;
		try {
			const unread = await this.commands.executeCommand<boolean>('studio.hasUnreadNotices', account);
			if (revision !== this.noticeRevision || typeof unread !== 'boolean') { return; }
			if (unread !== this.socialUnread) {
				this.socialUnread = unread;
				this.paint();
			}
			const feed = unread ? await this.commands.executeCommand<SocialResult>('studio.getSocialSnapshot', '', 'notices', account).catch(() => undefined) : undefined;
			if (revision !== this.noticeRevision) { return; }
			if (!unread) { this.socialTrayNotices = []; }
			else if (feed && 'notices' in feed) { this.socialTrayNotices = feed.notices.filter(notice => !notice.read); }
			await this.publishTrayNotifications();
		} catch { /* Keep the last known badge while the same account is offline. */ }
	}

	private async readImTrayNotices(): Promise<void> {
		const account = this.account?.signedIn ? this.account.scopeKey : undefined;
		if (!account) { return; }
		const revision = ++this.imTrayRevision;
		try {
			const notices = await this.commands.executeCommand<IStudioTrayNotifications | undefined>('studio.getTrayImNotices', account);
			if (revision === this.imTrayRevision) {
				this.imTrayNotices = notices;
				await this.publishTrayNotifications();
			}
		} catch { /* Preserve the last confirmed snapshot on a transient failure. */ }
	}

	private async publishTrayNotifications(): Promise<void> {
		const scope = this.trayScope;
		const im = this.imTrayNotices ?? emptyStudioTrayNotifications;
		const local = this.notices.unread();
		// The hosted unread summary describes the same chats as the live IM preview.
		const social = this.socialTrayNotices.filter(notice => !this.imTrayNotices || !notice.id.startsWith('im-unread:'));
		const t = (en: string, zh: string) => this.language.startsWith('zh') ? zh : en;
		const items = [...im.items, ...[...local, ...social].map(notice => ({ title: studioNoticeTitle(notice, t), detail: notice.detail }))].slice(0, studioTrayPreviewLimit);
		const count = Math.min(1e9, im.count + local.length + (social.length || Number(this.socialUnread === true && !this.socialTrayNotices.length)));
		const snapshot = JSON.stringify([scope, count, items]);
		if (snapshot === this.trayPublished) { return; }
		this.trayPublished = snapshot;
		await this.native.setStudioTrayNotifications({ count, items }, scope).catch(() => {
			if (this.trayPublished === snapshot) { this.trayPublished = undefined; }
		});
	}

	private async markAllNoticesRead(includeIm = false): Promise<void> {
		const scope = this.trayScope;
		const checkScope = () => { if (scope !== this.trayScope || this._store.isDisposed) { throw new Error('The notification account changed'); } };
		try {
			await this.notices.readAll();
			checkScope();
			if (!this.start.state?.platform || !this.account?.signedIn) { return; }
			const account = this.account.scopeKey;
			if (!account) { throw new Error('The notification account is unavailable'); }
			// The hosted summary may be the only IM notice until the first live snapshot arrives.
			const hasImUnread = this.imTrayNotices ? this.imTrayNotices.count > 0 : this.socialTrayNotices.some(notice => notice.id.startsWith('im-unread:'));
			if (includeIm && hasImUnread && await this.commands.executeCommand<boolean>('studio.markAllImMessagesRead', account) !== true) {
				throw new Error('IM unread messages could not be marked as read');
			}
			checkScope();
			// Run this after IM so a pending hosted summary can't be posted after read-all.
			await this.commands.executeCommand('studio.markAllNoticesRead', account);
			checkScope();
			++this.noticeRevision;
			this.socialUnread = false;
			this.socialTrayNotices = [];
			this.paint();
		} finally {
			if (scope === this.trayScope && !this._store.isDisposed) {
				await this.readImTrayNotices();
				await this.publishTrayNotifications();
				this.paint();
				this.refreshInbox.schedule();
				this.refreshSocialState();
			}
		}
	}

	private async clearReadNotices(): Promise<void> {
		const scope = this.trayScope;
		await this.notices.clearRead();
		if (scope !== this.trayScope || this._store.isDisposed) { return; }
		if (!this.start.state?.platform || !this.account?.signedIn) { return; }
		const account = this.account.scopeKey;
		if (!account) { throw new Error('The notification account is unavailable'); }
		const feed = await this.commands.executeCommand<SocialResult>('studio.getSocialSnapshot', '', 'notices', account);
		if (scope !== this.trayScope || this._store.isDisposed) { return; }
		if (!feed) { throw new Error('Social data unavailable'); }
		if ('notices' in feed) { await this.notices.dismissReadSocialNotices(account, feed.notices); }
		if (!document.hidden && !this.view.element.hidden) { this.view.refreshSocial(); }
	}

	private projectHistory(): LaunchpadProject[] {
		const owner = this.account?.workspaceOwner;
		const state = this.start.state;
		if (!this.projectScopeReady()) { return []; }
		const records = (state?.recent ?? []).flatMap<LaunchpadProject>(row => row.kind === 'folder' || row.kind === 'workspace'
			? [{ ...row, kind: row.kind, name: row.projectName || row.label, path: URI.parse(row.uri).fsPath }] : []);
		if (owner) { return records; }
		const native = new Set(this.recent.map(row => row.uri));
		return [...this.recent, ...records.filter(row => row.pinnedAt && !native.has(row.uri))];
	}

	private toolbarState(): LaunchpadToolbar {
		const scope = this.previewScope, account = this.account;
		if (!scope) {
			if (this.blockedOwner && this.blockedOwner === account?.scopeKey) { return { unread: false }; }
			const owner = account?.hasAccount ? account.scopeKey ?? account.workspaceOwner : 'local';
			return { key: account?.scopeKey, avatar: account?.hasAccount ? account : undefined,
				unread: (!!owner && this.notices.unreadForOwner(owner) === true) || (account?.signedIn === true && this.socialUnread === true) };
		}
		if (!validPreviewScope(scope)) { return { unread: false }; }
		if (scope.owner === 'local') { return { unread: this.notices.unreadForOwner('local') === true }; }
		if ((account?.scopeKey && account.scopeKey !== scope.owner) || account?.status === 'expired' ||
			(account?.status === 'signed-out' && !this.start.state?.workspaceRestoring)) { return { unread: false }; }
		const live = account?.scopeKey === scope.owner && account.hasAccount ? account : undefined;
		return { key: scope.owner, avatar: live?.signedIn ? live : scope.avatar ?? live,
			unread: this.unreadPreview.unread(scope, this.notices.unreadForOwner(scope.owner), live?.signedIn ? this.socialUnread : undefined) };
	}

	private paint(): void {
		const state = this.start.state;
		const owner = this.account?.workspaceOwner;
		const historyRows = this.projectHistory();
		const scope = this.previewScope;
		const cached = validPreviewScope(scope) ? this.preview : undefined;
		const wrongScope = scope ? owner !== scope.owner || !validPreviewScope(scope) : !!this.blockedOwner && this.blockedOwner === owner;
		const loading = wrongScope || !this.projectScopeReady() || !owner && !this.hasProjectSnapshot;
		const windows = loading ? [] : this.windows.filter(window => window.studioWorkspaceOwner === owner);
		// Account history can arrive before both the native scan and the Bot catalogue. Keep
		// cached instances in their history slots until the authoritative list (even []) arrives.
		const projects = this.libraryExtras?.projects ?? (state?.platform && cached ? cached.recent.filter(p => p.managed).map(p => ({ ...p, previewOnly: true as const })) : []);
		const extra = new Map(projects.map(project => [project.uri, project]));
		const hidden = new Set(this.libraryExtras?.hiddenUris);
		const builtins = new Map(this.builtinProjects?.map(p => [p.uri, p]));
		if (this.builtinPending) {
			for (const p of cached?.builtins ?? []) { if (!builtins.has(p.uri)) { builtins.set(p.uri, { ...p, previewOnly: true }); } }
		}
		// Extension-owned workspaces need their library record, not a filename fallback.
		const metadata = new Map(state?.workspaceOwner === owner ? state?.recent.map(row => [row.uri, row]) : undefined);
		const roots = this.managedWorkspaceRoots ?? [...this.workspaceRoots()];
		const visible = (row: LaunchpadProject) => !builtins.has(row.uri) && !this.builtinWorkspaceUris.has(row.uri) && !hidden.has(row.uri)
			&& (extra.has(row.uri) || !metadata.get(row.uri)?.managed && !this.isManagedWorkspace(row, roots));
		const live = new Map<string, LaunchpadProject>();
		for (const window of windows) {
			if (!live.has(window.uri) || window.dirty) { live.set(window.uri, window); }
		}
		const enrich = (row: LaunchpadProject, window?: LaunchpadProject): LaunchpadProject => {
			const managed = extra.get(row.uri);
			const info = metadata.get(row.uri);
			if (managed) { return { ...managed, ...projectHistoryFields(info), windowId: row.windowId ?? window?.windowId, dirty: row.dirty ?? window?.dirty }; }
			const saved = this.savedProjects.get(row.uri);
			// Once inspected, an absent field is authoritative (e.g. a plain folder replacing a release).
			const details = info?.artwork ? info : { ...saved, ...info };
			return { ...row, pinnedAt: info?.pinnedAt, projectId: details.projectId, projectType: details.projectType, distribution: details.distribution, storeImported: details.storeImported,
				artwork: details.artwork, entries: details.entries, avatarUrl: details.avatarUrl, version: details.version, description: details.description,
				name: details.projectName || info?.label || saved?.name || row.name, lastOpened: info?.lastOpened ?? saved?.lastOpened,
				windowId: row.windowId ?? window?.windowId, dirty: row.dirty ?? window?.dirty, missing: !window && row.windowId === undefined && this.missing.has(row.uri) };
		};
		const history = new Map(historyRows.filter(visible).map(row => [row.uri, row]));
		for (const row of projects) { if (!history.has(row.uri)) { history.set(row.uri, row); } }
		const builtinProjects = [...builtins.values()].map(row => ({ ...row, windowId: live.get(row.uri)?.windowId }));
		const cachedRows = new Map(cached?.recent.map(p => [p.uri, p]));
		let waitingForMetadata = false;
		const recent = [...history.values()].map(raw => {
			const row = enrich(raw, live.get(raw.uri));
			const previous = cachedRows.get(row.uri);
			if (row.kind !== 'folder' || row.artwork || !previous || previous.managed || !(previous.projectType || previous.distribution) ||
				(row.projectId && row.projectId !== previous.projectId) || (row.distribution && row.distribution !== previous.distribution) || (row.projectType && row.projectType !== previous.projectType)) {
				return row;
			}
			waitingForMetadata = true;
			if (!row.projectType && !row.distribution) {
				return { ...previous, pinnedAt: row.pinnedAt, lastOpened: row.lastOpened ?? previous.lastOpened, previewOnly: true as const };
			}
			return { ...row, previewProjectId: previous.projectId, avatarUrl: row.avatarUrl ?? previous.avatarUrl, entryTypes: previous.entryTypes,
				artwork: row.distribution ? previous.artwork : undefined };
		});
		const preview = loading ? cached : undefined;
		const shownRecent = preview?.recent ?? (loading ? [] : recent);
		const shownBuiltins = preview?.builtins ?? (loading ? [] : builtinProjects);
		this.presentedPreview = new Map([...shownRecent, ...shownBuiltins].filter(p => preview || p.previewOnly).map(p => [p.uri, p]));
		// Slow window, built-in or optional IM scans must not make the whole library read-only.
		const complete = this.hasProjectSnapshot && !waitingForMetadata && !this.presentedPreview.size && !this.builtinPending
			&& !(state?.platform && !this.libraryExtras && cached?.recent.some(p => p.managed));
		if (scope && !loading && complete) {
			this.latestLibrary = { scope, data: { recent, builtins: builtinProjects } };
			this.saveLibrary.schedule();
		}
		this.view.update({ windows: loading ? [] : windows.filter(visible).map(row => enrich(row)), recent: shownRecent, canCreate: !!state?.canCreate && !state.busy,
			workbenchScope: validPreviewScope(scope) && (!this.account?.scopeKey || this.account.scopeKey === scope.owner) ? scope.key : undefined,
			workbenchPending: this.builtinPending || waitingForMetadata || !!this.presentedPreview.size,
			libraryLoading: loading && !preview, libraryPreview: !!preview, libraryAppearance: validPreviewScope(scope) && (!wrongScope || !!preview) ? this.appearance : undefined,
			platform: !!state?.platform, account: this.account, toolbar: this.toolbarState(), inbox: this.inbox, notices: this.notices.list(), notificationUnread: this.socialUnread === true || this.notices.hasUnread(),
			dismissedSocialNoticeIds: this.notices.dismissedSocialNoticeIds,
			libraryCategory: loading ? undefined : this.libraryCategory, builtinProjects: shownBuiltins });
		if (this.startupHandoff.isScheduled() && (this.view.workbenchReadyToShow ||
			!loading && (!this.builtinPending || shownBuiltins.length) &&
			(!state?.platform || this.appearance?.listingsKnown || !shownRecent.some(p => p.projectId)))) { this.revealLaunchpad(); }
		this.scopeChange.fire();
	}
}
