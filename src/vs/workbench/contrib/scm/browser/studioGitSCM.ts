/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { OverlayLayoutElement } from '../../../../base/browser/overlayLayoutElement.js';
import { Orientation } from '../../../../base/browser/ui/sash/sash.js';
import { mainWindow } from '../../../../base/browser/window.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable, DisposableStore, toDisposable } from '../../../../base/common/lifecycle.js';
import { Schemas } from '../../../../base/common/network.js';
import { observableValue } from '../../../../base/common/observable.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { URI } from '../../../../base/common/uri.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { ServiceCollection } from '../../../../platform/instantiation/common/serviceCollection.js';
import { IUriIdentityService } from '../../../../platform/uriIdentity/common/uriIdentity.js';
import { IWorkspaceTrustManagementService } from '../../../../platform/workspace/common/workspaceTrust.js';
import { registerStudioSourceControl, type StudioSourceControlTarget } from '../../../browser/studioSourceControl.js';
import { ISCMRepository, ISCMService, ISCMViewService, ISCMViewVisibleRepositoryChangeEvent, VIEW_PANE_ID } from '../common/scm.js';
import { SCMViewPane } from './scmViewPane.js';

/** Share the provider, input box and action menus with VS Code, but never
 * change which repositories the user's ordinary Source Control view displays. */
function scopedView(views: ISCMViewService, root: ISCMRepository, scm: ISCMService, identity: IUriIdentityService, store: DisposableStore, changed: () => void): ISCMViewService {
	const updates = store.add(new Emitter<ISCMViewVisibleRepositoryChangeEvent>());
	const focus = store.add(new Emitter<ISCMRepository | undefined>());
	const active = observableValue('studioGitActiveRepository', { repository: root, pinned: false });
	const listeners = store.add(new DisposableStore());
	let repositories: ISCMRepository[] = [];
	function refresh(): void {
		// Only follow registered submodule relationships inside the selected
		// checkout. A sibling worktree can have the same parent provider.
		const members = new Map([[root.provider.id, root]]);
		const candidates = Array.from(scm.repositories).filter(({ provider }) => provider.providerId === 'git'
			&& provider.parentId && provider.rootUri && identity.extUri.isEqualOrParent(provider.rootUri, root.provider.rootUri!)
			&& ThemeIcon.isThemeIcon(provider.iconPath) && provider.iconPath.id === 'archive');
		let previousSize: number;
		do {
			previousSize = members.size;
			for (const item of candidates) {
				if (members.has(item.provider.parentId!)) { members.set(item.provider.id, item); }
			}
		} while (previousSize !== members.size);
		const next = [...members.values()];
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

class StudioGitSCM extends Disposable {
	private readonly body = this._register(new DisposableStore());
	private readonly status = document.createElement('div');
	private pane?: SCMViewPane;
	private host?: HTMLElement;
	private visible = false;
	private generation = 0;

	constructor(
		private readonly parent: HTMLElement,
		private readonly target: StudioSourceControlTarget,
		@IInstantiationService private readonly services: IInstantiationService,
		@IContextKeyService private readonly keys: IContextKeyService,
		@ISCMService private readonly scm: ISCMService,
		@ISCMViewService private readonly views: ISCMViewService,
		@IWorkspaceTrustManagementService private readonly trust: IWorkspaceTrustManagementService,
		@IFileService private readonly files: IFileService,
		@IUriIdentityService private readonly identity: IUriIdentityService,
		@ICommandService private readonly commands: ICommandService,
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
		this.host = this.pane = undefined;
		this.status.hidden = false;
		this.status.textContent = this.target.t('Source Control could not open this repository. Check Git and folder trust, or use the working tree preview.', '无法打开此仓库。请检查 Git 和文件夹信任设置，也可以切回工作区预览变更。');
		const retry = document.createElement('button');
		retry.className = 'lp-outline';
		retry.textContent = this.target.t('Retry', '重试');
		retry.onclick = () => this.load();
		this.status.append(retry);
	}

	setVisible(visible: boolean): void {
		if (visible === this.visible) { return; }
		this.visible = visible;
		if (this.host) { this.host.hidden = !visible; }
		this.pane?.setVisible(visible);
		if (!visible) { this.generation++; return; }
		if (this.pane) { this.layout(); }
		else { this.load(); }
	}

	private load(): void {
		this.body.clear();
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
		// The CLI supplies only a fingerprint. Resolve the folder from the
		// workbench's saved project/session, never from a webview path.
		let root = folder?.scheme === Schemas.file ? await this.files.realpath(folder) ?? folder : undefined;
		if (!root || !await matchesDirectory(root, repository)) {
			root = undefined;
			for (const candidate of draftFolders ?? []) {
				if (!this.current(generation)) { return; }
				if (candidate.scheme !== Schemas.file || !await matchesDirectory(candidate, repository)) { continue; }
				const real = await this.files.realpath(candidate) ?? candidate;
				if (await matchesDirectory(real, repository)) { root = real; }
				break;
			}
		}
		if (!this.current(generation)) { return; }
		if (!root || !await this.files.exists(URI.joinPath(root, '.git'))) {
			if (this.current(generation)) { this.unavailable(); }
			return;
		}
		const matches = (item: ISCMRepository) => item.provider.providerId === 'git'
			&& this.identity.extUri.isEqual(item.provider.rootUri, root);
		const find = () => Array.from(this.scm.repositories).find(matches);
		if (!this.current(generation)) { return; }
		if (!find()) {
			await this.commands.executeCommand('git.openRepository', root.fsPath);
		}
		if (!this.current(generation)) { return; }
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
		const overlay = this.body.add(new OverlayLayoutElement());
		const host = this.host = overlay.content;
		host.className = 'part sidebar lp-native-scm';
		(this.parent.closest('.monaco-workbench') ?? this.parent).append(overlay.root);
		overlay.setAnchorElement(this.parent);
		const container = document.createElement('div');
		container.className = 'monaco-pane-view scm-viewlet';
		host.append(container);
		const keys = this.body.add(this.keys.createScoped(host));
		const child = this.body.add(this.services.createChild(new ServiceCollection(
			[IContextKeyService, keys], [ISCMViewService, scopedView(this.views, repository, this.scm, this.identity, this.body, this.target.changed)])));
		const pane = this.pane = this.body.add(child.createInstance(SCMViewPane, {
			id: VIEW_PANE_ID, title: this.target.t('Changes', '更改'), expanded: true, embedded: true,
		}));
		pane.orientation = Orientation.VERTICAL;
		pane.collapsible = false;
		container.append(pane.element);
		pane.render();
		this.status.hidden = true;
		pane.setVisible(true);
		const observer = new mainWindow.ResizeObserver(() => this.layout());
		observer.observe(this.parent);
		this.body.add(toDisposable(() => observer.disconnect()));
		this.body.add(this.scm.onDidRemoveRepository(item => { if (item === repository) { this.unavailable(); } }));
		this.layout();
	}

	private layout(): void {
		if (!this.visible || !this.pane || !this.parent.clientWidth || !this.parent.clientHeight) { return; }
		this.pane.orthogonalSize = this.parent.clientWidth;
		this.pane.layout(this.parent.clientHeight);
	}
}

registerStudioSourceControl((parent, target, services) => services.createInstance(StudioGitSCM, parent, target));
