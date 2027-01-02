/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Orientation } from '../../../../base/browser/ui/sash/sash.js';
import { mainWindow } from '../../../../base/browser/window.js';
import { RunOnceScheduler } from '../../../../base/common/async.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable, DisposableStore, toDisposable, type IDisposable } from '../../../../base/common/lifecycle.js';
import { Schemas } from '../../../../base/common/network.js';
import { autorun, observableValue } from '../../../../base/common/observable.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { URI } from '../../../../base/common/uri.js';
import { CommandsRegistry, ICommandService } from '../../../../platform/commands/common/commands.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { ServiceCollection } from '../../../../platform/instantiation/common/serviceCollection.js';
import { IUriIdentityService } from '../../../../platform/uriIdentity/common/uriIdentity.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IWorkspaceTrustManagementService } from '../../../../platform/workspace/common/workspaceTrust.js';
import { registerStudioSourceControl, registerStudioFolderGit, registerStudioGitStatusBar, type StudioGitLocation, type StudioGitMode, type FolderGitStatus, type StudioFolderGit, type StudioSourceControlTarget } from '../../../browser/studioSourceControl.js';
import { ISCMRepository, ISCMResource, ISCMService, ISCMViewService, ISCMViewVisibleRepositoryChangeEvent, VIEW_PANE_ID } from '../common/scm.js';
import { SCMViewPane } from './scmViewPane.js';
import { StudioGitGraph } from './studioGitGraph.js';
import { StudioGitStatusBar } from './studioGitStatusBar.js';

function isIndependentRepository({ provider }: ISCMRepository): boolean {
	return !provider.parentId && provider.contextValue.get() !== 'worktree'
		&& (!ThemeIcon.isThemeIcon(provider.iconPath) || provider.iconPath.id === 'repo');
}

function gitFamily(root: ISCMRepository, scm: ISCMService, identity: IUriIdentityService, scope = root.provider.rootUri!): ISCMRepository[] {
	// Include independent repositories already opened by VS Code below this
	// root. Follow only submodule edges, never a provider's linked worktrees.
	const members = new Map([[root.provider.id, root]]);
	const candidates: ISCMRepository[] = [];
	for (const item of scm.repositories) {
		const { provider } = item;
		if (item === root || provider.providerId !== 'git' || !provider.rootUri || !identity.extUri.isEqualOrParent(provider.rootUri, scope)) { continue; }
		if (provider.parentId && ThemeIcon.isThemeIcon(provider.iconPath) && provider.iconPath.id === 'archive') { candidates.push(item); }
		else if (isIndependentRepository(item)) { members.set(provider.id, item); }
	}
	let previousSize: number;
	do {
		previousSize = members.size;
		for (const item of candidates) {
			if (members.has(item.provider.parentId!)) { members.set(item.provider.id, item); }
		}
	} while (previousSize !== members.size);
	return [...members.values()];
}

/** Share the provider, input box and action menus with VS Code, but never
 * change which repositories the user's ordinary Source Control view displays. */
function scopedView(views: ISCMViewService, root: ISCMRepository, scm: ISCMService, identity: IUriIdentityService, store: DisposableStore, changed: () => void, scope?: URI): ISCMViewService {
	const updates = store.add(new Emitter<ISCMViewVisibleRepositoryChangeEvent>());
	const focus = store.add(new Emitter<ISCMRepository | undefined>());
	const active = observableValue('studioGitActiveRepository', { repository: root, pinned: false });
	const listeners = store.add(new DisposableStore());
	let repositories: ISCMRepository[] = [];
	function refresh(): void {
		const next = gitFamily(root, scm, identity, scope);
		const added = next.filter(item => !repositories.includes(item));
		const removed = repositories.filter(item => !next.includes(item));
		if (!added.length && !removed.length) { return; }
		repositories = next;
		listeners.clear();
		for (const item of repositories) { listeners.add(item.provider.onDidChangeResources(changed)); }
		if (!next.includes(active.get().repository)) {
			active.set({ repository: root, pinned: false }, undefined);
			focus.fire(root);
		}
		updates.fire({ added, removed });
	}
	refresh();
	store.add(Event.any(scm.onDidAddRepository, scm.onDidRemoveRepository)(refresh));
	return {
		_serviceBrand: undefined,
		menus: views.menus,
		selectionModeConfig: views.selectionModeConfig,
		explorerEnabledConfig: views.explorerEnabledConfig,
		graphShowIncomingChangesConfig: views.graphShowIncomingChangesConfig,
		graphShowOutgoingChangesConfig: views.graphShowOutgoingChangesConfig,
		didFinishLoadingRepositories: views.didFinishLoadingRepositories,
		get repositories() { return repositories; }, get visibleRepositories() { return repositories; },
		onDidChangeRepositories: updates.event, onDidChangeVisibleRepositories: updates.event,
		isVisible: item => repositories.includes(item),
		toggleVisibility() {}, toggleSortKey() {}, toggleSelectionMode() {},
		get focusedRepository() { return active.get().repository; }, onDidFocusRepository: focus.event,
		focus(item) {
			if (!repositories.includes(item)) { return; }
			if (active.get().repository !== item) {
				active.set({ repository: item, pinned: false }, undefined);
				focus.fire(item);
			}
			views.focus(item);
		},
		activeRepository: active, pinActiveRepository() {},
		getRepositoryNotice: item => views.getRepositoryNotice(item),
		setRepositoryNotice: (item, notice) => views.setRepositoryNotice(item, notice),
		showStructuralDiff: views.showStructuralDiff,
		setShowStructuralDiff: show => views.setShowStructuralDiff(show),
	};
}

async function matchesDirectory(directory: URI, repository: string): Promise<boolean> {
	const paths = [directory.fsPath];
	// URI.fsPath lowercases drive letters. Node realpath may retain uppercase.
	if (/^[a-z]:/i.test(directory.fsPath)) { paths.push(directory.fsPath[0].toUpperCase() + directory.fsPath.slice(1)); }
	for (const path of paths) {
		const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(path));
		if (Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('') === repository) { return true; }
	}
	return false;
}

async function resolveChatFolder({ folder, repository, draftFolders }: StudioGitLocation, files: IFileService, current: () => boolean): Promise<URI | undefined> {
	// The CLI supplies only a fingerprint. Resolve the folder from the
	// workbench's saved project/session, never from a webview path.
	let root = folder?.scheme === Schemas.file ? await files.realpath(folder) ?? folder : undefined;
	if (!root || !await matchesDirectory(root, repository)) {
		root = undefined;
		for (const candidate of draftFolders ?? []) {
			if (!current()) { return; }
			if (candidate.scheme !== Schemas.file || !await matchesDirectory(candidate, repository)) { continue; }
			const real = await files.realpath(candidate) ?? candidate;
			if (await matchesDirectory(real, repository)) { root = real; }
			break;
		}
	}
	return root;
}

const LAUNCHPAD_GIT_RELEASE_DELAY_MS = 5000;

interface RepositoryLeaseEntry {
	readonly root: URI;
	count: number;
	managed: boolean;
	timer?: RunOnceScheduler;
}

/** Reference-counts repositories opened by Launchpad outside the window's workspace
 * so switching projects releases idle repositories and their file watchers. */
class LaunchpadGitLeaseManager {
	private readonly leases = new Map<string, RepositoryLeaseEntry>();
	private readonly releasedByLease = new Set<string>();

	acquire(key: string, root: URI, managed: boolean, commands: ICommandService): IDisposable {
		this.releasedByLease.delete(key);
		let entry = this.leases.get(key);
		if (!entry) {
			entry = { root, count: 0, managed };
			this.leases.set(key, entry);
		} else {
			if (managed) { entry.managed = true; }
			entry.timer?.dispose();
			entry.timer = undefined;
		}
		entry.count++;
		let released = false;
		return toDisposable(() => {
			if (released) { return; }
			released = true;
			const current = this.leases.get(key);
			if (!current || --current.count > 0) { return; }
			if (!current.managed) {
				this.leases.delete(key);
				return;
			}
			current.timer?.dispose();
			current.timer = new RunOnceScheduler(() => {
				const latest = this.leases.get(key);
				if (!latest || latest.count > 0) { return; }
				this.leases.delete(key);
				latest.timer?.dispose();
				if (CommandsRegistry.getCommand('git._studioReleaseRepository')) {
					this.releasedByLease.add(key);
					void commands.executeCommand('git._studioReleaseRepository', latest.root.fsPath).then(undefined, () => undefined);
				}
			}, LAUNCHPAD_GIT_RELEASE_DELAY_MS);
			current.timer.schedule();
		});
	}

	wasReleased(key: string): boolean {
		return this.releasedByLease.has(key);
	}
}

const launchpadGitLeases = new LaunchpadGitLeaseManager();

class StudioGitSCM extends Disposable {
	private readonly body = this._register(new DisposableStore());
	private readonly status = document.createElement('div');
	private pane?: SCMViewPane;
	private host?: HTMLElement;
	private scope?: ISCMViewService;
	private graph?: StudioGitGraph;
	private mode: StudioGitMode = 'scm';
	private lastSize?: { width: number; height: number };
	private visible = false;
	private generation = 0;

	constructor(
		private readonly parent: HTMLElement,
		private readonly target: StudioSourceControlTarget | (Omit<StudioSourceControlTarget, 'repository'> & { repository: ISCMRepository }),
		@IInstantiationService private readonly services: IInstantiationService,
		@IContextKeyService private readonly keys: IContextKeyService,
		@ISCMService private readonly scm: ISCMService,
		@ISCMViewService private readonly views: ISCMViewService,
		@IWorkspaceTrustManagementService private readonly trust: IWorkspaceTrustManagementService,
		@IFileService private readonly files: IFileService,
		@IUriIdentityService private readonly identity: IUriIdentityService,
		@ICommandService private readonly commands: ICommandService,
		@IWorkspaceContextService private readonly workspace: IWorkspaceContextService,
	) {
		super();
		this.status.className = 'lp-git-loading';
		this.status.setAttribute('role', 'status');
		this.parent.append(this.status);
		this._register(toDisposable(() => this.status.remove()));
		this._register(this.trust.onDidChangeTrust(trusted => { if (!trusted) { this.unavailable(); } }));
	}

	private unavailable(): void {
		if (this._store.isDisposed) { return; }
		this.generation++;
		this.body.clear();
		this.scope = this.graph = this.host = this.pane = this.lastSize = undefined;
		this.status.hidden = false;
		this.status.textContent = this.target.t('Source Control could not open this repository. Check Git and folder trust, or use the working tree preview.', '无法打开此仓库。请检查 Git 和文件夹信任设置，也可以切回工作区预览变更。');
		const retry = document.createElement('button');
		retry.className = 'lp-outline';
		retry.textContent = this.target.t('Retry', '重试');
		retry.onclick = () => this.load();
		this.status.append(retry);
	}

	setVisible(visible: boolean, mode: StudioGitMode = this.mode): void {
		if (visible === this.visible && mode === this.mode) { return; }
		const opening = !this.visible;
		this.mode = mode;
		this.visible = visible;
		if (!visible) { this.generation++; }
		if (this.scope) { this.showView(this.scope); }
		else if (visible && (opening || this.status.childElementCount)) { this.load(); }
	}

	private load(): void {
		this.body.clear();
		this.scope = this.graph = this.host = this.pane = this.lastSize = undefined;
		this.status.hidden = false;
		const generation = ++this.generation;
		this.status.textContent = this.target.t('Opening Source Control…', '正在打开源代码管理…');
		void this.open(generation).catch(() => { if (this.current(generation)) { this.unavailable(); } });
	}

	private current(generation: number): boolean {
		return !this._store.isDisposed && this.visible && generation === this.generation;
	}

	private async open(generation: number): Promise<void> {
		const { folder, repository, draftFolders } = this.target;
		if (!this.trust.isWorkspaceTrusted()) { this.unavailable(); return; }
		if (typeof repository !== 'string') {
			if (Array.from(this.scm.repositories).includes(repository)) { this.mount(repository); }
			else { this.unavailable(); }
			return;
		}
		const root = await resolveChatFolder({ folder, repository, draftFolders }, this.files, () => this.current(generation));
		if (!this.current(generation)) { return; }
		if (!root || !await this.files.exists(URI.joinPath(root, '.git'))) {
			if (this.current(generation)) { this.unavailable(); }
			return;
		}
		const matches = (item: ISCMRepository) => item.provider.providerId === 'git'
			&& this.identity.extUri.isEqual(item.provider.rootUri, root);
		const find = () => Array.from(this.scm.repositories).find(matches);
		if (!this.current(generation)) { return; }
		let openedByLaunchpad = false;
		if (!find()) {
			openedByLaunchpad = !this.workspace.getWorkspaceFolder(root);
			await this.commands.executeCommand('git.openRepository', root.fsPath);
		}
		if (!this.current(generation)) { return; }
		if (!this.workspace.getWorkspaceFolder(root)) {
			this.body.add(launchpadGitLeases.acquire(this.identity.extUri.getComparisonKey(root), root, openedByLaunchpad, this.commands));
		}
		const found = find();
		if (found) { this.mount(found); return; }
		// Extension-host provider registration may finish after the command.
		const pending = this.body.add(new DisposableStore());
		pending.add(this.scm.onDidAddRepository(item => {
			if (this.current(generation) && matches(item)) { pending.clear(); this.mount(item); }
		}));
		const timeout = mainWindow.setTimeout(() => { if (this.current(generation)) { this.unavailable(); } }, 8000);
		pending.add(toDisposable(() => mainWindow.clearTimeout(timeout)));
	}

	private mount(repository: ISCMRepository): void {
		this.scope = scopedView(this.views, repository, this.scm, this.identity, this.body, this.target.changed,
			typeof this.target.repository === 'string' ? undefined : this.target.folder);
		this.body.add(this.scm.onDidRemoveRepository(item => { if (item === repository) { this.unavailable(); } }));
		this.status.hidden = true;
		this.showView(this.scope);
	}

	private showView(scope: ISCMViewService): void {
		const changes = this.visible && this.mode === 'scm';
		const graph = this.visible && this.mode === 'graph';
		if (this.host) { this.host.hidden = !changes; }
		this.pane?.setEmbeddedSuspended(!changes);
		if (graph && !this.graph) {
			this.graph = this.body.add(this.services.createInstance(StudioGitGraph, this.parent, {
				repositories: () => scope.repositories,
				onDidChange: Event.signal(scope.onDidChangeRepositories),
			}, this.target.t));
		}
		this.graph?.setVisible(graph);
		if (!changes) { return; }
		if (this.pane) { this.layout(); return; }
		const host = this.host = document.createElement('div');
		host.className = 'part sidebar lp-native-scm lp-native-surface';
		this.parent.append(host);
		this.body.add(toDisposable(() => host.remove()));
		const container = document.createElement('div');
		container.className = 'monaco-pane-view scm-viewlet';
		host.append(container);
		const keys = this.body.add(this.keys.createScoped(host));
		const child = this.body.add(this.services.createChild(new ServiceCollection(
			[IContextKeyService, keys], [ISCMViewService, scope])));
		const pane = this.pane = this.body.add(child.createInstance(SCMViewPane, {
			id: VIEW_PANE_ID, title: this.target.t('Changes', '更改'), expanded: true, embedded: true,
		}));
		pane.orientation = Orientation.VERTICAL;
		pane.collapsible = false;
		container.append(pane.element);
		pane.render();
		pane.setVisible(true);
		const observer = new mainWindow.ResizeObserver(() => this.layout());
		observer.observe(this.parent);
		this.body.add(toDisposable(() => observer.disconnect()));
		this.lastSize = undefined;
		this.layout();
	}

	private layout(): void {
		if (!this.visible || this.mode !== 'scm' || !this.pane || !this.parent.clientWidth || !this.parent.clientHeight) { return; }
		const width = this.parent.clientWidth;
		const height = this.parent.clientHeight;
		if (this.lastSize?.width === width && this.lastSize.height === height) { return; }
		this.lastSize = { width, height };
		this.pane.orthogonalSize = width;
		this.pane.layout(height);
	}
}

registerStudioSourceControl((parent, target, services) => services.createInstance(StudioGitSCM, parent, target));

/** Folder windows use the Git extension's repository model, even without a Bot
 * session. A launchpad folder is outside the window's workspace, so request an
 * explicit open for its own .git directory (or worktree file) on first display. */
class FolderGit extends Disposable implements StudioFolderGit {
	private readonly changes = this._register(new Emitter<void>());
	readonly onDidChange = this.changes.event;
	private readonly binding = this._register(new DisposableStore());
	private readonly lease = this._register(new DisposableStore());
	private readonly publish = this._register(new RunOnceScheduler(() => this.update(), 80));
	private readonly reconcile = this._register(new RunOnceScheduler(() => this.bind(), 80));
	private readonly resources = new Map<string, ISCMResource>();
	private root?: URI;
	private containerFolder?: URI;
	private requested = false;
	private repository?: ISCMRepository;
	private visible = false;
	private generation = 0;
	status: FolderGitStatus | undefined;

	constructor(
		private readonly folder: URI,
		@IInstantiationService private readonly services: IInstantiationService,
		@ISCMService private readonly scm: ISCMService,
		@IWorkspaceTrustManagementService private readonly trust: IWorkspaceTrustManagementService,
		@IFileService private readonly files: IFileService,
		@IUriIdentityService private readonly identity: IUriIdentityService,
		@ICommandService private readonly commands: ICommandService,
		@IConfigurationService private readonly configuration: IConfigurationService,
		@IWorkspaceContextService private readonly workspace: IWorkspaceContextService,
	) {
		super();
		this._register(Event.any(scm.onDidAddRepository, scm.onDidRemoveRepository)(item => {
			if (item === this.repository) { this.bind(); }
			else if (this.visible && item.provider.providerId === 'git') { this.reconcile.schedule(); }
		}));
		this._register(trust.onDidChangeTrust(() => this.detect()));
		this._register(configuration.onDidChangeConfiguration(event => {
			if (event.affectsConfiguration('git.enabled', { resource: folder })) { this.detect(); }
		}));
		this._register(files.onDidFilesChange(event => {
			if (!this.visible || this.repository) { return; }
			const dotGit = URI.joinPath(folder, '.git');
			if (event.rawAdded.some(uri => identity.extUri.isEqual(uri, dotGit))) {
				this.requested = false;
				this.detect();
			}
		}));
	}

	setVisible(visible: boolean): void {
		if (visible === this.visible) { return; }
		this.visible = visible;
		if (visible) { this.detect(); }
		else { this.generation++; this.binding.clear(); this.lease.clear(); this.reconcile.cancel(); this.publish.cancel(); }
	}

	private enabled(): boolean {
		return !this._store.isDisposed && this.visible && this.trust.isWorkspaceTrusted()
			&& this.configuration.getValue<boolean>('git.enabled', { resource: this.folder }) !== false;
	}

	private detect(): void {
		const generation = ++this.generation;
		if (!this.enabled()) { this.requested = false; this.lease.clear(); this.bind(); return; }
		const current = () => generation === this.generation && this.enabled();
		void (async () => {
			const root = await this.files.realpath(this.folder) ?? this.folder;
			if (!current()) { return; }
			this.root = root;
			const key = this.identity.extUri.getComparisonKey(root);
			if (launchpadGitLeases.wasReleased(key)) { this.requested = false; }
			this.reconcile.cancel();
			this.bind();
			const outsideWorkspace = !this.workspace.getWorkspaceFolder(this.folder) && root.scheme === Schemas.file;
			if (this.repository) {
				if (outsideWorkspace) {
					this.lease.clear();
					this.lease.add(launchpadGitLeases.acquire(key, root, false, this.commands));
				}
				return;
			}
			// VS Code discovers workspace folders itself. Do not reopen a repository
			// the user closed, or keep prompting for trust on subsequent tab switches.
			if (this.requested || !outsideWorkspace) { return; }
			if (!await this.files.exists(URI.joinPath(root, '.git')) || !current() || this.repository || this.requested) { return; }
			this.requested = true;
			this.lease.clear();
			this.lease.add(launchpadGitLeases.acquire(key, root, true, this.commands));
			await this.commands.executeCommand('git.openRepository', root.fsPath);
		})().catch(() => { /* A missing Git installation must not prevent browsing. */ });
	}

	private bind(): void {
		this.binding.clear();
		const root = this.root;
		const providers = this.enabled() && root ? Array.from(this.scm.repositories).filter(({ provider }) => provider.providerId === 'git' && provider.rootUri) : [];
		let repo = providers.find(({ provider }) => this.identity.extUri.isEqual(provider.rootUri, root) || this.identity.extUri.isEqual(provider.rootUri, this.folder));
		this.containerFolder = undefined;
		// For a subfolder opened in Steam, respect the Git extension's own
		// parent-folder policy. Never scan or open ancestors from the launchpad.
		if (!repo && root && this.workspace.getWorkspaceFolder(this.folder)) {
			repo = providers.filter(({ provider }) => this.identity.extUri.isEqualOrParent(root, provider.rootUri!))
				.sort((a, b) => b.provider.rootUri!.path.length - a.provider.rootUri!.path.length)[0];
			// A workspace folder may itself be unversioned and contain several
			// independent checkouts. Use only repositories VS Code already opened.
			if (!repo) {
				repo = providers.find(item => isIndependentRepository(item) && this.identity.extUri.isEqualOrParent(item.provider.rootUri!, root));
				if (repo) { this.containerFolder = root; }
			}
		}
		const replaced = this.repository !== repo;
		this.repository = repo;
		if (repo) {
			this.requested = true;
			const family = gitFamily(repo, this.scm, this.identity, this.containerFolder);
			for (const item of family) {
				this.binding.add(item.provider.onDidChangeResources(() => this.publish.schedule()));
				this.binding.add(item.provider.onDidChangeResourceGroups(() => this.publish.schedule()));
			}
			this.binding.add(autorun(reader => {
				repo.provider.statusBarCommands.read(reader);
				repo.provider.historyProvider.read(reader)?.historyItemRef.read(reader);
				this.publish.schedule();
			}));
		}
		this.publish.cancel();
		this.update(replaced);
	}

	private update(replaced = false): void {
		const previous = this.status;
		const root = this.repository;
		this.resources.clear();
		if (root) {
			for (const { provider } of gitFamily(root, this.scm, this.identity, this.containerFolder)) {
				for (const group of provider.groups) {
					for (const item of group.resources) {
						const key = this.identity.extUri.getComparisonKey(item.sourceUri);
						// One path may have both staged and unstaged edits. Prefer the
						// working tree when the user asks for changes from the file list.
						if (!this.resources.has(key) || group.id === 'workingTree') { this.resources.set(key, item); }
					}
				}
			}
			const commands = root.provider.statusBarCommands.get() ?? [];
			const checkout = commands.find(command => command.id === 'git.checkout') ?? commands[0];
			const ref = root.provider.historyProvider.get()?.historyItemRef.get();
			const branch = ref?.name || checkout?.title.replace(/^\$\([^)]+\)\s*/, '').trim() || 'Git';
			const sync = commands.find(command => command.id === 'git.sync' || command.title.startsWith('$(sync)'));
			this.status = { branch, changed: this.resources.size, ...(sync && {
				behind: Number(/(\d+)\u2193/.exec(sync.title)?.[1] ?? 0), ahead: Number(/(\d+)\u2191/.exec(sync.title)?.[1] ?? 0),
			}) };
		} else {
			this.status = undefined;
		}
		if (replaced || JSON.stringify(previous) !== JSON.stringify(this.status)) { this.changes.fire(); }
	}

	hasChange(resource: URI): boolean {
		return this.enabled() && this.resources.has(this.identity.extUri.getComparisonKey(resource));
	}

	async openChange(resource: URI): Promise<void> {
		// Pass the selected SCM item, just like a resource context menu. This
		// preserves the exact repository and supports separate untracked groups.
		const item = this.resources.get(this.identity.extUri.getComparisonKey(resource));
		if (this.enabled() && item && item.resourceGroup.resources.includes(item)) {
			await this.commands.executeCommand('git.openChange', item);
		}
	}

	refresh(): void {
		if (!this.enabled()) { return; }
		if (!this.repository) { this.requested = false; this.detect(); return; }
		void this.commands.executeCommand('git.refresh', this.repository.provider.rootUri).then(undefined, () => undefined);
	}

	mountStatusBar(host: HTMLElement, t: StudioSourceControlTarget['t']): IDisposable {
		return this.services.createInstance(StudioGitStatusBar, host, this.onDidChange, () => {
			const root = this.repository;
			if (!this.enabled() || !root || !Array.from(this.scm.repositories).includes(root)) { return []; }
			return gitFamily(root, this.scm, this.identity, this.containerFolder);
		}, t, !!this.workspace.getWorkspaceFolder(this.folder));
	}

	createPane(parent: HTMLElement, t: StudioSourceControlTarget['t']): StudioGitSCM {
		return this.services.createInstance(StudioGitSCM, parent, { repository: this.repository!, folder: this.containerFolder, t, changed: () => this.publish.schedule() });
	}
}

registerStudioFolderGit((folder, services) => services.createInstance(FolderGit, folder));

registerStudioGitStatusBar((host, source, services, t) => {
	const store = new DisposableStore();
	const files = services.invokeFunction(accessor => accessor.get(IFileService));
	// A Bot message supplies only a fingerprint. Never route a native Git
	// command to an unverified path, even if the folder selection changes.
	void resolveChatFolder(source, files, () => !store.isDisposed).then(root => {
		if (!root || store.isDisposed) { return; }
		const git = store.add(services.createInstance(FolderGit, root));
		store.add(git.mountStatusBar(host, t));
		// Keep the conversation's change count current after a native Git
		// operation. Skip initial binding and coalesce resource/ref events.
		const refresh = store.add(new RunOnceScheduler(() => source.changed?.(), 350));
		let bound = false;
		store.add(git.onDidChange(() => {
			if (bound && git.status) { refresh.schedule(); }
			bound = !!git.status;
		}));
		git.setVisible(true);
	}, () => { /* The CLI preview remains usable when a directory disappears. */ });
	return store;
});
