/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { ProjectTransfer } from './studioLaunchpadTransfers.js';
import { addDisposableListener } from '../../base/browser/dom.js';
import { mainWindow } from '../../base/browser/window.js';
import { mountStudioBotManagement } from './studioBotManagementView.js';
import { mountStudioCredentials } from './studioBotDialog.js';
import { IContextKeyService } from '../../platform/contextkey/common/contextkey.js';
import { RunOnceScheduler, Throttler } from '../../base/common/async.js';
import { Disposable, MutableDisposable, toDisposable } from '../../base/common/lifecycle.js';
import { Schemas } from '../../base/common/network.js';
import { basenameOrAuthority } from '../../base/common/resources.js';
import { URI } from '../../base/common/uri.js';
import { isUUID } from '../../base/common/uuid.js';
import { IWorkspaceContextService } from '../../platform/workspace/common/workspace.js';
import { getNLSLanguage } from '../../nls.js';
import { IClipboardService } from '../../platform/clipboard/common/clipboardService.js';
import { CommandsRegistry, ICommandService } from '../../platform/commands/common/commands.js';
import { IContextMenuService } from '../../platform/contextview/browser/contextView.js';
import { IDialogService, IFileDialogService } from '../../platform/dialogs/common/dialogs.js';
import { FileOperationResult, IFileService, toFileOperationResult } from '../../platform/files/common/files.js';
import { IHoverService } from '../../platform/hover/browser/hover.js';
import { IInstantiationService } from '../../platform/instantiation/common/instantiation.js';
import { ILabelService } from '../../platform/label/common/label.js';
import { INotificationService } from '../../platform/notification/common/notification.js';
import { IOpenerService } from '../../platform/opener/common/opener.js';
import { IProductService } from '../../platform/product/common/productService.js';
import { IQuickInputService } from '../../platform/quickinput/common/quickInput.js';
import { IStorageService } from '../../platform/storage/common/storage.js';
import { IWorkspacesService, isRecentFolder } from '../../platform/workspaces/common/workspaces.js';
import { IWebviewService } from '../contrib/webview/browser/webview.js';
import { IWebviewViewService } from '../contrib/webviewView/browser/webviewViewService.js';
import type { BrowserHostService } from '../services/host/browser/browserHostService.js';
import { IHostService } from '../services/host/browser/host.js';
import { IWorkbenchLayoutService } from '../services/layout/browser/layoutService.js';
import { IStatusbarService, StatusbarAlignment } from '../services/statusbar/browser/statusbar.js';
import { IStudioStartService, StudioStartState, isStudioProjectScopeReady } from './parts/editor/studioStart.js';
import { LaunchpadProject, StudioLaunchpadView } from './studioLaunchpadView.js';
import { InboxAction, launchpadAccount, LaunchpadAccount, LaunchpadDirectory, LaunchpadInbox, LaunchpadMenuAccount, SocialResult } from './studioLaunchpadProfile.js';
import { StudioLaunchpadSettings } from './studioLaunchpadSettings.js';
import { projectUsageBridge } from './studioProjectUsage.js';
import { projectHistoryFields, projectRuntimeDependencyReader } from './studioProjectDetails.js';
import { CatalogPage } from './studioLaunchpadStore.js';
import { StudioLaunchpadStoreFrame } from './studioLaunchpadStoreFrame.js';
import { LaunchpadProjectMetadata, projectCoverReader, setLibraryPinned } from './studioLaunchpadCards.js';
import type { LibraryDetailAction } from './studioLaunchpadLibrary.js';
import { StudioNotificationInbox } from './studioNotificationInbox.js';
import { LaunchpadAppView, StudioLaunchpadChat } from './studioLaunchpadChat.js';
import { createWebChatWebview, openStudioWebIm } from './studioWebLaunchpadApp.js';
import './media/studioLaunchpad.css';

function studioLabel(en: string, zh: string): string { return getNLSLanguage()?.startsWith('zh') ? zh : en; }

type RecentProject = StudioStartState['recent'][number];
type LibraryExtras = { projects: LaunchpadProject[]; hiddenUris: string[] };

export class StudioWebLaunchpadNavigation extends Disposable {

	constructor(@IStatusbarService statusbar: IStatusbarService, @INotificationService notifications: INotificationService,
		@IWorkspaceContextService workspace: IWorkspaceContextService, @IStudioStartService start: IStudioStartService, @ICommandService commands: ICommandService) {
		super();
		// Only the same-origin launchpad that opened this tab may reuse it. Check
		// both the live account and the current root, including after a reload.
		try {
			const opener: Window | null = mainWindow.opener;
			if (opener?.document.querySelector('.studio-web-launchpad-window')) {
				this._register(addDisposableListener(opener, 'studio-reveal-bot-chat', (event: Event) => {
					const target = (event as CustomEvent).detail;
					const current = workspace.getWorkspace();
					const uri = current.configuration ?? (current.folders.length === 1 ? current.folders[0].uri : undefined);
					if (event.defaultPrevented || !uri || uri.scheme !== Schemas.vscodeRemote || uri.toString() !== target?.uri
						|| !start.state || !isStudioProjectScopeReady(start.state, target.owner, true) || typeof target.conversationId !== 'string' || !isUUID(target.conversationId)) { return; }
					event.preventDefault();
					mainWindow.focus();
					void commands.executeCommand('studio.internalRevealBotChat', { uri: uri.with({ scheme: Schemas.file, authority: '' }).toString(),
						entryId: target.entryId, conversationId: target.conversationId }).catch(error => notifications.error(error));
				}));
			}
		} catch { /* A cross-origin opener cannot be a Studio launchpad. */ }
		const title = studioLabel('Studio Launchpad', 'Studio 启动台');
		this._register(CommandsRegistry.registerCommand('studio.showLaunchpad', () => {
			try {
				const launchpad: Window | null = mainWindow.opener;
				if (launchpad && !launchpad.closed && launchpad.document.querySelector('.studio-web-launchpad-window')) {
					launchpad.focus();
					return;
				}
			} catch { /* The opener may have navigated away. */ }
			const home = new URL(mainWindow.location.href);
			home.search = '?launchpad=1';
			home.hash = '';
			if (!mainWindow.open(home.href, '_blank')) {
				notifications.warn(studioLabel('The browser blocked the Launchpad tab. Allow pop-ups for this site and try again.', '浏览器拦截了启动台标签页。请允许此站点打开弹出式窗口后重试。'));
			}
		}));
		this._register(statusbar.addEntry({ name: title, text: '$(home) ' + title, ariaLabel: title, tooltip: title, command: 'studio.showLaunchpad' },
			'studio.showLaunchpad', StatusbarAlignment.LEFT, 100));
	}
}

export class StudioWebLaunchpad extends Disposable {

	private readonly view: StudioLaunchpadView;
	private readonly settings: StudioLaunchpadSettings;
	private readonly refreshInbox = this._register(new RunOnceScheduler(() => void this.readInbox(), 160));
	private readonly refreshNotices = this._register(new RunOnceScheduler(() => void this.readNotices(), 160));
	private readonly projectReads = this._register(new MutableDisposable<Throttler>());
	private readonly projectRefresh = this._register(new RunOnceScheduler(() => {
		const reads = this.projectReads.value ?? (this.projectReads.value = new Throttler());
		void reads.queue(() => this.refreshProjects()).catch(error => { if (reads === this.projectReads.value) { this.notifications.error(error); } });
	}, 100));
	private readonly builtinRefresh = this._register(new RunOnceScheduler(() => void this.refreshBuiltins(), 100));
	private builtinReading = false;
	private builtinSettled = false;
	private account?: LaunchpadAccount;
	private accountRevision = 0;
	private inbox?: LaunchpadInbox;
	private inboxRevision = 0;
	private socialUnread = false;
	private noticeRevision = 0;
	private projects?: LaunchpadProject[];
	private libraryExtras?: LibraryExtras;
	private readonly missingProjects = new Set<string>();
	private projectOwner?: string;
	private projectScopeRevision = 0;
	private startVisibilitySettled = false;
	private recent = new Map<string, RecentProject>();
	private builtinProjects?: LaunchpadProject[];
	private revision = 0;

	constructor(
		private readonly authority: string,
		private readonly notices: StudioNotificationInbox,
		@IStudioStartService private readonly start: IStudioStartService,
		@IWorkbenchLayoutService layout: IWorkbenchLayoutService,
		@ICommandService private readonly commands: ICommandService,
		@IHostService private readonly host: BrowserHostService,
		@IFileDialogService private readonly dialogs: IFileDialogService,
		@IDialogService private readonly dialogService: IDialogService,
		@IFileService private readonly files: IFileService,
		@IWorkspacesService private readonly workspaces: IWorkspacesService,
		@ILabelService private readonly labels: ILabelService,
		@INotificationService private readonly notifications: INotificationService,
		@IClipboardService clipboard: IClipboardService,
		@IOpenerService opener: IOpenerService,
		@IContextMenuService contextMenu: IContextMenuService,
		@IHoverService hoverService: IHoverService,
		@IContextKeyService contextKeys: IContextKeyService,
		@IWebviewService webviews: IWebviewService,
		@IWebviewViewService webviewViews: IWebviewViewService,
		@IProductService product: IProductService,
		@IStorageService storage: IStorageService,
		@IQuickInputService quickInput: IQuickInputService,
		@IInstantiationService instantiation: IInstantiationService,
	) {
		super();
		const run = (operation: Promise<unknown>) => { void operation.catch(error => notifications.error(error)); };
		let preview: { key: string; accountUrl?: string } | undefined;
		const inlineChat = this._register(new StudioLaunchpadChat(studioLabel, commands,
			(_key, view, _surface, life, current) => createWebChatWebview(webviews, opener, clipboard, view, preview?.accountUrl, life, current)));
		this._register(CommandsRegistry.registerCommand('studio.internalPrepareLaunchpadApp', (_accessor, key: string, app: { accountUrl?: string }) => {
			if (!inlineChat.opening || this._store.isDisposed) { return false; }
			preview = { key, accountUrl: app?.accountUrl };
			return true;
		}));
		this._register(CommandsRegistry.registerCommand('studio.internalShowLaunchpadApp', (_accessor, key: string, requestId: string, view: LaunchpadAppView) =>
			preview?.key === key && inlineChat.show(key, requestId, view)));
		this._register(CommandsRegistry.registerCommand('studio.internalCloseLaunchpadApp', (_accessor, key: string) => {
			if (preview?.key === key) { preview = undefined; inlineChat.revoke(); }
		}));
		this._register(toDisposable(() => {
			if (preview) { void commands.executeCommand('studio.internalReleaseHostedLaunchpadApp', preview.key).catch(() => undefined); }
		}));
		const storeFrame = new StudioLaunchpadStoreFrame(studioLabel, () => run(commands.executeCommand('studio.openStoreInBrowser')), webviews, webviewViews);
		this.view = this._register(new StudioLaunchpadView(getNLSLanguage() ?? 'en', {
			open: () => run(this.pickAndOpen('folder')),
			workspace: () => run(this.pickAndOpen('workspace')),
			create: () => run(commands.executeCommand('studio.createProject')),
			botChats: { storage, instantiation, webviews, views: webviewViews, keys: contextKeys, localUri: p => this.localUri(URI.parse(p.uri))?.toString(),
				openFolder: directory => run(this.openWorkingFolder(directory)),
				workspace: (project, entryId, conversationId) => run(this.openChatWorkspace(project, entryId, conversationId)) },
			controlTransfer: (id, scope, action, source) => commands.executeCommand(source === 'server' ? 'studio.internalControlSourceDownload' : 'studio.internalControlProjectTransfer', id, scope, action).catch(error => notifications.error(error)),
			importLink: value => run(commands.executeCommand('studio.importProjectFromLink', value)),
			pickFolders: () => this.pickFolders(),
			addFolders: folders => run(this.importFolders(folders)),
			project: project => run(this.openProject(project, project.builtin ? {} : undefined)),
			runProject: (project, entryId) => run(this.openProject(project, { entryId })),
			canMountBotManagement: (kind, project) => kind === 'settings' && !!this.localUri(URI.parse(project.uri)),
			mountBotManagement: (kind, project, entryId, modal) => {
				const uri = this.localUri(URI.parse(project.uri));
				if (!uri || kind !== 'settings') { modal.fail(); return; }
				mountStudioBotManagement(kind, { uri: uri.toString(), projectId: project.projectId, entryId, owner: this.account?.workspaceOwner ?? null }, modal, webviews, webviewViews, contextKeys);
			},
			canOpenBotCredentials: project => !!this.localUri(URI.parse(project.uri)),
			openBotCredentials: (project, entryId, modal) => {
				const uri = this.localUri(URI.parse(project.uri));
				if (!uri) { modal.fail(); return; }
				mountStudioCredentials(modal, key => commands.executeCommand('studio.internalOpenBotCredentials', { uri: uri.toString(), projectId: project.projectId, entryId }, this.account?.workspaceOwner ?? null, key));
			},
			remove: project => run(this.removeProject(project)),
			setPinned: (project, pinned) => {
				const { owner, current } = this.projectScope();
				const uri = this.pinUri(project.uri, owner);
				if (current() && uri) { run(setLibraryPinned(commands, owner, project, uri, pinned)); }
			},
			canRemove: project => !project.managed,
			copyPath: project => run(clipboard.writeText(project.path)),
			detailActions: async (project, source) => {
				const local = this.localUri(URI.parse(project.uri));
				return source === 'local' && local && !local.query && !local.fragment && this.start.state?.platform && this.projectScopeReady() && !project.builtin
					? commands.executeCommand<LibraryDetailAction[]>('studio.listFolderBotActions', { ...project, uri: local.toString() }, this.account?.workspaceOwner ?? null) : [];
			},
			runDetailAction: (project, action) => this.runFolderBotAction(project, action),
			usage: projectUsageBridge(commands, clipboard, storage, () => this.account?.workspaceOwner, value => this.localUri(URI.parse(value))?.toString() ?? value),
			readRuntimeDependencies: projectRuntimeDependencyReader(commands, value => this.localUri(URI.parse(value))?.toString()),
			storeAvailable: () => !!this.start.state?.platform,
			readPublished: async ids => this.start.state?.platform ? commands.executeCommand('studio.internalReadPublishedProjects', ids) : undefined,
			publishedCover: async key => this.start.state?.platform ? commands.executeCommand('studio.internalReadPublishedArtwork', key) : undefined,
			readActivity: async projects => {
				const local = new Map(projects.flatMap(row => {
					const uri = this.localUri(URI.parse(row.uri));
					return uri ? [[uri.toString(), row] as const] : [];
				}));
				const active = await commands.executeCommand<string[]>('studio.internalReadLibraryActivity', [...local].map(([uri, row]) => ({ ...row, uri })));
				return active?.flatMap(uri => local.get(uri)?.uri ?? []);
			},
			openLabel: project => project.builtin ? studioLabel('Open in new tab', '在新标签页打开')
				: project.managed ? studioLabel('Open Bot workspace', '打开 Bot 工作区')
					: project.missing ? studioLabel('Locate project…', '重新定位项目…') : studioLabel('Open in workbench', '在工作台打开'),
			contextMenu, hoverService,
			cover: projectCoverReader(files, uri => !!this.localUri(uri) && !uri.query && !uri.fragment),
			settings: () => run(commands.executeCommand('studio.openSettings', { section: 'account', target: 'user' })),
			profile: {
				contextMenu,
				signIn: () => run(commands.executeCommand('studio.launchpadSignIn')),
				retryConnection: () => run(commands.executeCommand('studio.refreshAccount')),
				chat: inlineChat,
				addContact: () => this.openInboxAction('add-contact'),
				createGroup: () => this.openInboxAction('create-group'),
				confirmRemoveFriend: async name => (await dialogService.confirm({ custom: { classes: ['studio-message-dialog'] },
					message: studioLabel(`Remove “${name}” from your friends?`, `从好友中移除「${name}」？`),
					primaryButton: studioLabel('Remove friend', '移除好友'),
				})).confirmed,
				social: (query, directory) => this.readSocial(query, directory),
				change: async action => { await commands.executeCommand('studio.changeSocial', action); this.refreshNotices.schedule(); },
				changeConversation: async action => {
					await commands.executeCommand('studio.changeLaunchpadConversation', action);
					this.refreshInbox.schedule(); this.view.refreshDirectory();
				},
				readNotice: id => run(notices.read(id)),
				readAllNotices: async () => {
					const account = this.account?.signedIn ? this.account.scopeKey : undefined;
					await notices.readAll();
					if (account && account === this.account?.scopeKey && this.account.signedIn) { await commands.executeCommand('studio.markAllNoticesRead', account); }
					this.refreshNotices.schedule();
				},
			},
			catalog: async request => {
				const page = await commands.executeCommand<CatalogPage>('studio.getLocalCatalog', request);
				if (!page) { throw new Error('Catalog unavailable'); }
				return page;
			},
			createExample: id => run(commands.executeCommand('studio.createExample', id)),
		}, quickInput, commands, notifications, storeFrame, {
			version: product.studioVersion,
			openAbout: () => run(commands.executeCommand('studio.openSettings', { section: 'about', target: 'user' })),
		}));

		const root = layout.mainContainer;
		root.append(this.view.element);
		const parts = Array.from(root.querySelectorAll<HTMLElement>('.part')).filter(part => !part.inert);
		for (const part of parts) { part.inert = true; }
		this._register(toDisposable(() => {
			++this.revision;
			++this.accountRevision; ++this.inboxRevision; ++this.noticeRevision;
			start.setVisible('launchpad', false);
			for (const part of parts) { part.inert = false; }
			this.view.element.remove();
		}));

		const changed = () => { ++this.revision; this.projectRefresh.schedule(this.projects ? undefined : 0); };
		const visible = () => {
			const isVisible = !document.hidden && !this.view.element.hidden;
			const activation = start.setVisible('launchpad', isVisible);
			if (isVisible && !start.state && !this.startVisibilitySettled && activation) {
				void activation.then(() => {
					this.startVisibilitySettled = true;
					// If the extension failed to publish its state, fall back to browser history.
					if (!start.state && !this._store.isDisposed) { changed(); }
				});
			}
		};
		const hideHome = () => { this.view.closePicker(); this.view.setVisible(false); visible(); };
		const showHome = () => {
			const fromSettings = this.settings.isOpen;
			this.settings.close();
			this.view.setVisible(true);
			if (fromSettings) { this.view.focusSettings(); } else { this.view.element.focus({ preventScroll: true }); }
			visible();
			this.refreshProfile();
		};
		this.settings = this._register(new StudioLaunchpadSettings(root, studioLabel, showHome, hideHome, message => notifications.error(message), webviews, webviewViews));
		this._register(CommandsRegistry.registerCommand('studio.internalShowLaunchpadSettings', (_accessor, title: string) =>
			this.settings.show(title, this.view.element.classList.contains('lp-pointer'))));
		this._register(CommandsRegistry.registerCommand('studio.internalCloseLaunchpadSettings', () => { if (this.settings.isOpen) { showHome(); } }));
		this._register(CommandsRegistry.registerCommand('studio.internalProjectTransfer', (_accessor, progress: ProjectTransfer, reveal?: boolean) => {
			const accepted = this.view.projectTransfer(progress, !!reveal);
			if (accepted && reveal) { showHome(); }
			return accepted;
		}));
		this._register(CommandsRegistry.registerCommand('studio.internalRevealStore', () => {
			showHome(); this.view.select('store'); return true;
		}));
		this._register(CommandsRegistry.registerCommand('studio.internalStudioSocialChanged', () => this.refreshProfile()));
		this._register(CommandsRegistry.registerCommand('studio.internalLaunchpadInboxChanged', () => {
			this.refreshInbox.schedule(); this.view.refreshDirectory();
		}));
		this._register(commands.onDidExecuteCommand(({ commandId, args }) => {
			if (commandId === 'studio.internalUpdateAccountMenuState' && start.state?.platform) {
				++this.accountRevision;
				this.setAccount(args[0] as LaunchpadMenuAccount);
			}
		}));
		this._register(CommandsRegistry.registerCommand('studio.internalLibraryProjectCategoryChanged', () => this.projectRefresh.schedule()));
		let platform: boolean | undefined;
		const updatePlatform = () => {
			if (start.state && platform !== start.state.platform) {
				platform = start.state.platform;
				const revision = ++this.accountRevision;
				// Managed Web uses the host's local project history even without platform sign-in.
				void commands.executeCommand<LaunchpadMenuAccount>('studio.internalGetAccountMenuState').then(account => {
					if (revision === this.accountRevision && !this._store.isDisposed) { this.setAccount(account); }
				}, () => undefined);
			}
			this.paint();
		};
		this._register(start.onDidChange(updatePlatform));
		const repaintNotices = this._register(new RunOnceScheduler(() => this.paint(), 100));
		this._register(notices.onDidChange(() => repaintNotices.schedule()));
		this._register(addDisposableListener(mainWindow, 'keydown', event => this.view.shortcut(event), true));
		this._register(addDisposableListener(document, 'visibilitychange', () => { visible(); this.refreshProfile(); }));
		const poll = mainWindow.setInterval(() => this.refreshProfile(), 60_000);
		this._register(toDisposable(() => mainWindow.clearInterval(poll)));
		const inboxPoll = mainWindow.setInterval(() => { if (!document.hidden) { notices.refresh(); } }, 5_000);
		this._register(toDisposable(() => mainWindow.clearInterval(inboxPoll)));
		const activityPoll = mainWindow.setInterval(() => this.view.refreshLibraryActivity(), 2_000);
		this._register(toDisposable(() => mainWindow.clearInterval(activityPoll)));

		this._register(workspaces.onDidChangeRecentlyOpened(changed));
		let projectState: string | undefined;
		const changedProjects = () => {
			const state = start.state;
			const key = JSON.stringify([state?.platform, state?.workspaceOwner, state?.workspaceRestoring, state?.recent]);
			if (key !== projectState) { projectState = key; changed(); }
		};
		this._register(start.onDidChange(changedProjects));
		this._register(addDisposableListener(mainWindow, 'focus', () => { changed(); this.refreshProfile(); }));
		this._register(addDisposableListener(document, 'visibilitychange', () => this.scheduleBuiltins()));
		this._register(start.onDidChange(() => { if (!this.builtinProjects) { this.scheduleBuiltins(); } }));
		this.view.element.focus({ preventScroll: true });
		updatePlatform();
		visible();
		this.scheduleBuiltins();
		changedProjects();
	}

	private setAccount(state?: LaunchpadMenuAccount): void {
		const account = launchpadAccount(state);
		const ownerChanged = !account?.scopeKey || this.account?.scopeKey !== account.scopeKey;
		const changed = this.account?.signedIn !== account?.signedIn || this.account?.scopeKey !== account?.scopeKey;
		if (this.account?.workspaceOwner !== account?.workspaceOwner) {
			this.projectReads.clear(); // A slow old host read must not block the next account.
			++this.projectScopeRevision;
			++this.revision; this.projects = undefined; this.recent.clear(); this.projectRefresh.schedule(0);
			this.libraryExtras = undefined;
			this.missingProjects.clear();
			this.builtinProjects = undefined;
			this.builtinSettled = false;
			this.builtinRefresh.cancel();
		}
		this.account = account;
		if (!this.builtinProjects) { this.scheduleBuiltins(); }
		if (changed) {
			++this.inboxRevision; ++this.noticeRevision;
			if (ownerChanged || (!account.signedIn && account.status !== 'checking')) { this.inbox = undefined; this.socialUnread = false; }
			this.refreshProfile();
		}
		this.paint();
	}

	private refreshProfile(): void {
		this.notices.refresh();
		if (!this.account?.signedIn || document.hidden || this.view.element.hidden || this._store.isDisposed) { return; }
		this.refreshInbox.schedule(); this.refreshNotices.schedule(); this.view.refreshSocial();
	}

	private async readSocial(query: string, includeDirectory: boolean): Promise<SocialResult> {
		const [result, directory] = await Promise.all([
			this.commands.executeCommand<SocialResult>('studio.getSocialSnapshot', query, undefined, this.account?.scopeKey),
			includeDirectory ? this.commands.executeCommand<LaunchpadDirectory>('studio.getLaunchpadDirectory').catch(() => undefined) : undefined,
		]);
		if (!result) { throw new Error('Social data unavailable'); }
		if ('unavailable' in result) { return directory ? { people: [], favorites: [], notices: [], directory } : result; }
		return { ...result, directory, directoryUnavailable: includeDirectory && !directory };
	}

	private async readInbox(): Promise<void> {
		if (!this.account?.signedIn || document.hidden || this._store.isDisposed) { return; }
		const revision = ++this.inboxRevision;
		const inbox = await this.commands.executeCommand<LaunchpadInbox>('studio.getLaunchpadInbox').catch(() => undefined);
		if (revision !== this.inboxRevision || this._store.isDisposed) { return; }
		const snapshot: LaunchpadInbox = inbox ?? { connection: 'offline', items: [], message: studioLabel('Recent chats are unavailable.', '暂时无法读取最近会话。') };
		const next = (snapshot.connection === 'offline' || snapshot.connection === 'connecting') && this.inbox?.items.length ? { ...snapshot, items: this.inbox.items } : snapshot;
		if (JSON.stringify(next) !== JSON.stringify(this.inbox)) { this.inbox = next; this.paint(); }
	}

	private async readNotices(): Promise<void> {
		if (!this.account?.signedIn || document.hidden || this._store.isDisposed) { return; }
		const revision = ++this.noticeRevision;
		const unread = await this.commands.executeCommand<boolean>('studio.hasUnreadNotices', this.account.scopeKey).catch(() => undefined);
		if (revision === this.noticeRevision && !this._store.isDisposed && typeof unread === 'boolean' && unread !== this.socialUnread) {
			this.socialUnread = unread;
			this.paint();
		}
	}

	private openInboxAction(action: InboxAction): void {
		if (!this.account?.signedIn) { return; }
		this.view.closePicker();
		openStudioWebIm({ kind: action }, this.notifications);
	}

	private hostUri(uri: URI): URI | undefined {
		// A Node extension host can publish file: URI strings. Those paths live on the Studio host.
		if (uri.scheme === Schemas.file && !uri.authority) { return uri.with({ scheme: Schemas.vscodeRemote, authority: this.authority }); }
		if (uri.scheme === Schemas.vscodeRemote && uri.authority === this.authority) { return uri; }
		return undefined;
	}
	private localUri(uri: URI): URI | undefined {
		return uri.scheme === Schemas.vscodeRemote && uri.authority === this.authority ? uri.with({ scheme: Schemas.file, authority: '' }) : undefined;
	}

	private async refreshProjects(): Promise<void> {
		const scope = this.projectScope();
		if (!scope.current()) { return; }
		const state = this.start.state;
		const { owner } = scope;
		const revision = ++this.revision;
		const current = () => revision === this.revision && scope.current();
		const history = owner ? undefined : await this.workspaces.getRecentlyOpened();
		if (!current()) { return; }
		const projects = new Map<string, LaunchpadProject>();
		const recent = new Map<string, RecentProject>();
		for (const row of state?.recent ?? []) {
			if (row.kind !== 'folder' && row.kind !== 'workspace') { continue; }
			const uri = this.hostUri(URI.parse(row.uri));
			if (!uri) { continue; }
			const key = uri.toString();
			if (!projects.has(key)) {
				recent.set(key, row);
				if (row.managed) { continue; } // Only the active Bot catalogue can supply a managed workspace.
				projects.set(key, { ...row, uri: key, kind: row.kind, name: row.projectName ?? row.label, path: this.labels.getUriLabel(uri) });
			}
		}
		for (const row of history?.workspaces ?? []) {
			const folder = isRecentFolder(row), uri = folder ? row.folderUri : row.workspace.configPath;
			if (uri.scheme === Schemas.vscodeRemote && uri.authority === this.authority && !projects.has(uri.toString()) && !recent.get(uri.toString())?.managed) {
				projects.set(uri.toString(), { uri: uri.toString(), kind: folder ? 'folder' : 'workspace', name: row.label ?? basenameOrAuthority(uri), path: this.labels.getUriLabel(uri) });
			}
		}
		// Browser history keeps paths only. Use the host's file URIs so the desktop reader also matches installed-project records.
		const uninspected = new Map<string, LaunchpadProject>();
		const hostUris = [...projects.keys()].flatMap(key => {
			const local = this.localUri(URI.parse(key));
			return local ? [local.toString()] : [];
		});
		const extras = state?.platform && this.commands.executeCommand<LibraryExtras>('studio.listLibraryExtraProjects', hostUris, owner ?? null).catch(() => undefined);
		for (const project of projects.values()) {
			if (state && project.kind === 'folder' && !project.artwork && !project.projectType && !project.distribution) {
				uninspected.set(URI.parse(project.uri).with({ scheme: Schemas.file, authority: '' }).toString(), project);
			}
		}
		// Resolve missing declarations alongside visibility/alias checks, not after the whole catalogue.
		const detection = uninspected.size ? this.commands.executeCommand<(LaunchpadProjectMetadata & { uri: string })[]>('studio.internalDetectProjectTypes', [...uninspected.keys()]).catch(() => undefined) : undefined;
		const result = extras ? await extras : undefined;
		if (!current()) { return; }
		const managed = state?.platform ? result ?? this.libraryExtras : undefined;
		if (state?.platform && !managed) {
			// Never render a generated workspace as an ordinary project while its owning catalogue is unavailable.
			for (const [key, project] of projects) {
				if (project.kind === 'workspace' && /\/(?:folder-bots|globalStorage\/studio\.studio-workstation)\//i.test(URI.parse(key).path)) {
					projects.delete(key); recent.delete(key);
				}
			}
		}
		for (const raw of managed?.hiddenUris ?? []) {
			const uri = this.hostUri(URI.parse(raw))?.toString();
			if (uri) { projects.delete(uri); recent.delete(uri); }
		}
		for (const project of managed?.projects ?? []) {
			if (!project.managed || project.kind !== 'workspace' || !project.parentUri) { continue; }
			const uri = this.hostUri(URI.parse(project.uri)), parent = this.hostUri(URI.parse(project.parentUri));
			if (uri && parent && !uri.query && !uri.fragment && uri.path.endsWith('.code-workspace')) {
				projects.set(uri.toString(), { ...project, ...projectHistoryFields(recent.get(uri.toString())), uri: uri.toString(), parentUri: parent.toString() });
			}
		}
		const publish = (rows: LaunchpadProject[]) => {
			this.libraryExtras = managed;
			this.recent = recent;
			this.projectOwner = owner;
			this.projects = rows;
			this.paint();
		};
		if (detection) {
			const pending = new Set([...uninspected.values()].filter(p => projects.get(p.uri) === p));
			const known = [...projects.values()].filter(p => !pending.has(p));
			if (known.length && !this.projects?.length) { publish(known); }
			const detected = await detection;
			if (!current()) { return; }
			for (const { uri, projectName, ...metadata } of detected ?? []) {
				const project = uninspected.get(uri);
				if (project && projects.get(project.uri) === project && (metadata.artwork || metadata.projectType || metadata.distribution)) {
					projects.set(project.uri, { ...project, ...metadata, name: projectName ?? project.name });
				}
			}
			const previous = new Map(this.projects?.map(p => [p.uri, p]));
			let incomplete = false;
			for (const project of pending) {
				if (projects.get(project.uri) !== project) { continue; }
				incomplete = true;
				const saved = previous.get(project.uri);
				if (saved) { projects.set(project.uri, saved); } else { projects.delete(project.uri); }
			}
			if (incomplete && !document.hidden) { this.projectRefresh.schedule(5000); }
			if (!projects.size && pending.size) {
				// No declaration was readable: don't replace the pending shelf with an authoritative empty state.
				this.projects = undefined; this.paint(); return;
			}
		}
		for (const key of this.missingProjects) { if (!projects.has(key)) { this.missingProjects.delete(key); } }
		publish([...projects.values()]);
	}

	private scheduleBuiltins(): void {
		if (this.projectScopeReady() && !document.hidden && !this.builtinReading && !this.builtinRefresh.isScheduled()) { this.builtinRefresh.schedule(); }
	}

	private async refreshBuiltins(): Promise<void> {
		if (!this.projectScopeReady() || document.hidden || this._store.isDisposed) { return; }
		const owner = this.account?.workspaceOwner;
		this.builtinReading = true;
		try {
			const result = await this.commands.executeCommand<{ projects: LaunchpadProject[]; pending?: boolean }>('studio.internalListBuiltinProjects');
			if (this._store.isDisposed || owner !== this.account?.workspaceOwner || !this.projectScopeReady()) { return; }
			this.builtinSettled = !result?.pending;
			if (!result) { this.paint(); return; }
			this.builtinProjects = result.projects.flatMap(project => {
				const uri = this.hostUri(URI.parse(project.uri));
				return uri && project.kind === 'folder' && project.distribution === 'release' ? [{ ...project, uri: uri.toString(), builtin: true as const }] : [];
			});
			this.paint();
			if (result.pending && !document.hidden) { this.builtinRefresh.schedule(1500); }
		} catch { if (!this._store.isDisposed && owner === this.account?.workspaceOwner) { this.builtinSettled = true; this.paint(); } }
		finally {
			this.builtinReading = false;
			if (!this._store.isDisposed && owner !== this.account?.workspaceOwner) { this.scheduleBuiltins(); }
		}
	}

	private paint(): void {
		const state = this.start.state;
		const recent = this.projectScopeReady() && this.projectOwner === this.account?.workspaceOwner ? this.projects : undefined;
		const builtins = new Set(this.builtinProjects?.map(project => project.uri));
		this.view.update({ windows: [], recent: recent?.filter(project => !builtins.has(project.uri)).map(project =>
			this.missingProjects.has(project.uri) ? { ...project, missing: true } : project) ?? [], builtinProjects: this.builtinProjects,
			workbenchScope: this.projectScopeReady() ? JSON.stringify([this.authority, this.account?.workspaceOwner ?? null]) : undefined,
			workbenchPending: !this.builtinSettled,
			collaborationPending: state ? state.workspaceRestoring : !this.startVisibilitySettled,
			libraryLoading: recent === undefined || !!state && !recent.length && !this.builtinProjects?.length && !this.builtinSettled,
			platform: !!state?.platform, account: this.account, inbox: this.inbox, canCreate: !!state?.canCreate && !state.busy,
			notices: this.notices.list(), notificationUnread: this.socialUnread || this.notices.hasUnread(), dismissedSocialNoticeIds: this.notices.dismissedSocialNoticeIds });
	}

	private projectScopeReady(): boolean {
		return isStudioProjectScopeReady(this.start.state, this.account?.workspaceOwner, this.startVisibilitySettled);
	}

	private pinUri(value: string, owner: string | undefined): string | undefined {
		const local = this.localUri(URI.parse(value));
		return local && (owner ? local.toString() : this.recent.get(value)?.uri ?? value);
	}

	private projectScope() {
		const revision = this.projectScopeRevision;
		return { owner: this.account?.workspaceOwner,
			current: () => revision === this.projectScopeRevision && !this._store.isDisposed && this.projectScopeReady() };
	}

	private async pickFolders(): Promise<URI[] | undefined> {
		const { current } = this.projectScope();
		if (!current()) { return; }
		const uris = await this.dialogs.showOpenDialog({ title: studioLabel('Import project', '导入项目'), openLabel: studioLabel('Add', '添加'),
			canSelectFolders: true, canSelectFiles: false, canSelectMany: true, availableFileSystems: [Schemas.vscodeRemote] });
		return current() ? uris : undefined;
	}

	private async importFolders(uris: URI[]): Promise<void> {
		const { owner, current } = this.projectScope();
		if (!uris.length || !current()) { return; }
		if (owner) {
			const local = uris.filter(uri => uri.scheme === Schemas.vscodeRemote && uri.authority === this.authority)
				.map(uri => uri.with({ scheme: Schemas.file, authority: '' }).toString());
			if (!await this.commands.executeCommand<boolean>('studio.internalEditWorkspaceHistory', owner, 'import', local)) { return; }
		} else { await this.workspaces.addRecentlyOpened(uris.map(folderUri => ({ folderUri }))); }
		if (current()) { this.view.addProjects(uris.flatMap(uri => this.localUri(uri)?.toString() ?? [])); }
	}

	private async pickAndOpen(kind: 'folder' | 'workspace'): Promise<void> {
		const { current } = this.projectScope();
		if (!current()) { return; }
		const uri = await this.pickProject(kind);
		if (uri && current()) {
			if (kind === 'folder') { await this.importFolders([uri]); }
			else { await this.host.openWindow([{ workspaceUri: uri }], { forceNewWindow: true }); }
		}
	}

	private async pickProject(kind: LaunchpadProject['kind'], locate = false): Promise<URI | undefined> {
		const folder = kind === 'folder';
		const selection = await this.dialogs.showOpenDialog({
			title: locate ? studioLabel('Locate project', '重新定位项目') : folder ? studioLabel('Open folder', '打开文件夹') : studioLabel('Open workspace', '打开工作区'),
			openLabel: locate ? studioLabel('Open', '打开') : undefined,
			canSelectFolders: folder, canSelectFiles: !folder, canSelectMany: false, availableFileSystems: [Schemas.vscodeRemote],
			filters: folder ? undefined : [{ name: studioLabel('Workspace', '工作区'), extensions: ['code-workspace'] }],
		});
		const uri = selection?.[0];
		return uri && this.localUri(uri) && !uri.query && !uri.fragment ? uri : undefined;
	}

	private async openWorkingFolder(directory: string): Promise<void> {
		const scope = this.projectScope();
		const uri = this.hostUri(URI.file(directory));
		if (!uri || !scope.current()) { return; }
		const stat = await this.files.stat(uri).catch(() => undefined);
		if (!scope.current()) { return; }
		if (!stat?.isDirectory) { throw new Error(studioLabel('Unable to open the working folder.', '无法打开工作文件夹。')); }
		await this.host.openWindow([{ folderUri: uri }], { forceNewWindow: true });
	}

	private async openChatWorkspace(project: LaunchpadProject, entryId?: string, conversationId?: string): Promise<void> {
		const scope = this.projectScope();
		if (!scope.current()) { return; }
		if (conversationId && !mainWindow.dispatchEvent(new CustomEvent('studio-reveal-bot-chat', { cancelable: true,
			detail: { owner: scope.owner, uri: project.uri, entryId, conversationId } }))) { return; }
		if (project.managed && conversationId) {
			await this.runFolderBotAction(project, 'open-folder-bot', conversationId);
		} else { await this.openProject(project, { entryId, conversationId }); }
	}

	private async openProject(project: LaunchpadProject, entry?: { entryId?: string; conversationId?: string }): Promise<void> {
		if (project.managed) { await this.runFolderBotAction(project, 'open-folder-bot'); return; }
		const scope = this.projectScope();
		const uri = URI.parse(project.uri);
		if (!scope.current() || !this.localUri(uri) || uri.query || uri.fragment) { return; }
		let present: boolean;
		try {
			const stat = await this.files.stat(uri);
			present = project.kind === 'folder' ? stat.isDirectory : stat.isFile;
		} catch (error) {
			if (!scope.current()) { return; }
			if (!(error instanceof Error) || toFileOperationResult(error) !== FileOperationResult.FILE_NOT_FOUND) { throw error; }
			present = false;
		}
		if (!scope.current()) { return; }
		if (!present) {
			if (project.builtin) { this.notifications.warn(studioLabel(`Project not found: ${project.path}`, `找不到项目：${project.path}`)); return; }
			await this.locateProject(project, scope);
			return;
		}
		if (this.missingProjects.delete(project.uri)) { this.paint(); }
		await this.host.openWindow([project.kind === 'folder' ? { folderUri: uri } : { workspaceUri: uri }], { forceNewWindow: true, studioProjectEntry: entry });
	}

	private async locateProject(project: LaunchpadProject, { owner, current }: ReturnType<StudioWebLaunchpad['projectScope']>): Promise<void> {
		this.missingProjects.add(project.uri);
		this.paint();
		const { result } = await this.dialogService.prompt<'locate' | 'remove'>({ custom: { classes: ['studio-message-dialog'] },
			type: 'warning', message: studioLabel('Project not found', '找不到项目'), detail: project.path,
			buttons: [{ label: studioLabel('Locate…', '重新定位…'), run: () => 'locate' },
				{ label: studioLabel('Remove record…', '移除打开记录…'), run: () => 'remove' }], cancelButton: true,
		});
		if (!current()) { return; }
		if (result === 'remove') { await this.removeProject(project); return; }
		if (result !== 'locate') { return; }
		const selected = await this.pickProject(project.kind, true);
		if (!selected || !current()) { return; }
		const stat = await this.files.stat(selected);
		const folder = project.kind === 'folder';
		if (!current() || !(folder ? stat.isDirectory : stat.isFile)) { return; }
		const opened = await this.host.openWorkspaceInNewTab(folder ? { folderUri: selected } : { workspaceUri: selected }, current);
		if (!opened || !current()) { return; }
		if (selected.toString() === project.uri) {
			if (this.missingProjects.delete(project.uri)) { this.paint(); }
			return;
		}
		if (project.pinnedAt) {
			const from = this.pinUri(project.uri, owner), to = this.pinUri(selected.toString(), owner);
			if (!from || !to || !await setLibraryPinned(this.commands, owner, { ...project, name: basenameOrAuthority(selected) }, to, true, from) || !current()) { return; }
		}
		const old = this.pinUri(project.uri, owner);
		if (old && (owner || this.recent.has(project.uri))) { await this.commands.executeCommand('studio.internalEditWorkspaceHistory', owner ?? null, 'remove', [old]); }
		if (!owner && current()) { await this.workspaces.removeRecentlyOpened([URI.parse(project.uri)]); }
	}

	private async runFolderBotAction(project: LaunchpadProject, action: string, conversationId?: string): Promise<void> {
		const scope = this.projectScope();
		const current = () => scope.current() && !!this.start.state?.platform;
		const uri = this.localUri(URI.parse(project.uri));
		if (!current() || !uri || uri.query || uri.fragment || project.builtin) { return; }
		try {
			const result = await this.commands.executeCommand<{ workspace?: string }>('studio.runFolderBotAction', uri.toString(), action, scope.owner ?? null);
			if (!result?.workspace || !current()) { return; }
			const workspace = this.hostUri(URI.parse(result.workspace));
			if (workspace && !workspace.query && !workspace.fragment && workspace.path.endsWith('.code-workspace')) {
				if (action !== 'open-folder-bot') {
					this.projectRefresh.schedule(0);
					this.view.addProjects([result.workspace]);
				} else if (conversationId) { await this.host.openWindow([{ workspaceUri: workspace }], { forceNewWindow: true, studioProjectEntry: { conversationId } }); }
				else { await this.host.openWorkspaceInNewTab({ workspaceUri: workspace }, current); }
			}
		} catch (error) { if (current()) { this.notifications.error(error); } }
	}

	private async removeProject(project: LaunchpadProject): Promise<void> {
		const { owner, current } = this.projectScope();
		if (project.builtin || project.managed || !current()) { return; }
		const record = { ...(this.recent.get(project.uri) ?? { kind: project.kind, label: project.name, lastOpened: 0 }),
			uri: this.pinUri(project.uri, owner) ?? project.uri };
		if (await this.commands.executeCommand<boolean>('studio.removeRecentProject', record, owner ?? null) && !owner && current()) {
			await this.workspaces.removeRecentlyOpened([URI.parse(project.uri)]);
		}
	}
}
