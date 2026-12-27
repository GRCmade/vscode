/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { setActionLoading, StudioLoading } from './studioLoading.js';
import { addDisposableListener, isHTMLElement } from '../../base/browser/dom.js';
import type { IDelayedHoverOptions } from '../../base/browser/ui/hover/hover.js';
import { HoverPosition } from '../../base/browser/ui/hover/hoverWidget.js';
import { IAction, Separator, toAction } from '../../base/common/actions.js';
import { RunOnceScheduler } from '../../base/common/async.js';
import { Disposable, DisposableStore, MutableDisposable } from '../../base/common/lifecycle.js';
import { createStudioBotDialog, type StudioBotDialogOutlet } from './studioBotDialog.js';
import { IContextMenuService } from '../../platform/contextview/browser/contextView.js';
import type { IHoverService } from '../../platform/hover/browser/hover.js';
import { studioBotIcon } from '../common/studioProjectIcons.js';
import { hasProjectRuntimeDependencies, projectDetails, projectTypeMark, storeUpgradeControl, type StudioRuntimeDependencyReader } from './studioProjectDetails.js';
import { PublishedProjectLookup, type LibraryAppearance, type PublishedProjects, type PublishedReader } from './studioPublishedProjects.js';
import { listingLabel, projectPurpose, publishedBadge, projectBotAction, projectBotManagementLabel, projectDetailActionGroup, projectRuntimeDependencyView, type ProjectBotAction, type ProjectDetailsEntry } from './studioProjectDetailsView.js';
import { projectUsageKey, StudioProjectUsage, type ProjectUsageBridge } from './studioProjectUsage.js';
import { edition, isPlainFolder, LaunchpadProject, libraryArtwork, openProjectLabel, projectMark, typeLabel } from './studioLaunchpadCards.js';
import { compareLibraryRows, displayVersion, libraryGroups, libraryVariants, type LibraryGroup, type LibraryVariant } from './studioLaunchpadVariants.js';
import { button, element, icon, LaunchpadLabel } from './studioLaunchpadPicker.js';

export interface LibraryProjectCategory {
	label: string;
	emptyLabel: string;
	projectUris: string[];
}
export interface LibraryDetailAction { id: string; label: string; icon?: string }
type ActivityProject = Pick<LaunchpadProject, 'uri' | 'projectId' | 'distribution' | 'managed'>;
type DetailActionSource = 'local' | 'account';
interface LibraryGroupSelection { uri: string; tag?: string }
interface DetailActionState { key: string; items: LibraryDetailAction[]; loading?: boolean }

export interface LibraryActions {
	listView?: boolean;
	setListView?(list: boolean): void;
	storeUpdateCountChanged?(count: number): void;
	storeUpdateAvailable?(project: LaunchpadProject, version: string): void;
	readPublished?: PublishedReader;
	rememberPublished?(key: string, result: PublishedProjects, ids: readonly string[]): void;
	storeAvailable?(): boolean;
	openStore?(): void;
	publishedCover?(key: string): Promise<string | undefined>;
	create(): void;
	importProjects(): void;
	project(p: LaunchpadProject, entryId?: string): void;
	openInNewWindow?(p: LaunchpadProject): void;
	openPreview?(p: LaunchpadProject, scopeKey?: string): Promise<void>;
	runProject?(p: LaunchpadProject, entryId?: string): void;
	inWorkbench?(p: LaunchpadProject): boolean;
	workbenchActions?(p: LaunchpadProject, entry?: Pick<ProjectDetailsEntry, 'entryId' | 'type'>): { id: string; label: string; glyph: string; open(origin: HTMLElement): void }[];
	canMountBotManagement?(kind: Exclude<ProjectBotAction, 'credentials'>, project: LaunchpadProject): boolean;
	mountBotManagement?(kind: Exclude<ProjectBotAction, 'credentials'>, project: LaunchpadProject, entryId: string | undefined, modal: LibraryBotModal): void;
	openBotCredentials?(p: LaunchpadProject, entryId: string | undefined, modal: LibraryBotModal): void;
	canOpenBotCredentials?(p: LaunchpadProject): boolean;
	remove(p: LaunchpadProject): void;
	setPinned?(p: LaunchpadProject, pinned: boolean): void;
	canRemove?(p: LaunchpadProject): boolean;
	reveal?(p: LaunchpadProject): void;
	copyPath(p: LaunchpadProject): void;
	openProjectSchedules?(p: LaunchpadProject, entryId?: string): void;
	contextMenu: IContextMenuService;
	hoverService: IHoverService;
	usage?: ProjectUsageBridge;
	readRuntimeDependencies?: StudioRuntimeDependencyReader;
	readStoreUpdate?(project: LaunchpadProject): Promise<string | undefined>;
	installStoreUpdate?(project: LaunchpadProject, ready: boolean): Promise<unknown>;
	openLabel?(p: LaunchpadProject): string;
	cover(p: LaunchpadProject): Promise<string | undefined>;
	readActivity?(projects: ActivityProject[]): Promise<string[] | undefined>;
	detailActions?(p: LaunchpadProject, source: DetailActionSource): Promise<LibraryDetailAction[] | undefined>;
	runDetailAction?(p: LaunchpadProject, id: string): Promise<void>;
}

export interface LibraryBotModal extends StudioBotDialogOutlet {
	readonly title: string;
}

export class LaunchpadLibrary extends Disposable {
	readonly element = element('div', 'lp-library');
	private readonly headingTitle = element('div', 'lp-library-name');
	private readonly indexButton: HTMLButtonElement;
	get detailOpen(): boolean { return !!(this.selected || this.pendingSelection); }
	get groupName(): string | undefined { return this.selectedGroup && this.projects.get(this.selectedGroup.uri)?.name; }
	private readonly index = element('div', 'lp-index lp-scroll');
	private readonly shelf = element('div', 'lp-shelf lp-scroll');
	private readonly toolbar = element('header', 'lp-library-title');
	private readonly content = element('div');
	private readonly loading = element('div', 'lp-library-loading lp-collection');
	private readonly createButton: HTMLButtonElement;
	private readonly importButton: HTMLButtonElement;
	private readonly search = element('input', 'lp-query');
	private readonly filters = element('div', 'lp-filters');
	private readonly filterButtons = new Map<string, HTMLButtonElement>();
	private readonly categoryButton: HTMLButtonElement;
	private readonly updatesButton: HTMLButtonElement;
	private readonly updateCount: HTMLElement;
	private updateAllButton?: HTMLButtonElement;
	private updatingAll = false;
	private readonly quickFilter: HTMLButtonElement;
	private readonly expansion = new Map<string, boolean>();
	private readonly filteredExpansion = new Map<string, boolean>();
	private readonly storeUpdateRefresh = this._register(new RunOnceScheduler(() => void this.readStoreUpdates(), 100));
	private storeUpdateRevision = 0;
	private launchpadVisible = false;
	private storeUpdateScope?: string;
	private storeUpdateTargets = new Map<string, LaunchpadProject>();
	private storeUpdates = new Map<string, string>();
	private readonly updateLabels = new Map<string, HTMLElement>();
	private readonly cards = new Map<string, HTMLButtonElement>();
	private readonly indexControls = new Map<string, HTMLElement>();
	private readonly contentControls = new Map<string, HTMLElement>();
	private readonly statusRows = new Map<HTMLButtonElement, { projects: LaunchpadProject[]; status: HTMLElement }>();
	private variants = new Map<string, LibraryVariant>();
	private category?: LibraryProjectCategory;
	private filter = 'all';
	private signature?: string;
	private actionScope = '';
	private workspaceOwner?: string;
	private actionRevision = 0;
	private localActionRevision = 0;
	private preview = false;
	private readonly detailActionStates = new Map<DetailActionSource, DetailActionState>();
	private readonly runningActions = new Set<string>();
	private updateDetailActions?: () => void;
	private readonly updateWorkbenchLabels: (() => void)[] = [];
	private projects = new Map<string, LaunchpadProject>();
	private originals = new Map<string, LaunchpadProject>();
	private readonly published = new PublishedProjectLookup();
	private appearance?: LibraryAppearance;
	private remoteRows?: LibraryAppearance['remoteRows'];
	private history = new Set<string>();
	private selected?: string;
	private selectedGroup?: LibraryGroupSelection;
	private pendingSelection?: string;
	private groupScroll = 0;
	private readonly opening = new StudioLoading();
	private readonly openingDeadline = this._register(new RunOnceScheduler(() => {
		if (!this.pendingSelection || !this.content.contains(this.opening.element)) { return; }
		this.show();
		const notice = element('p', 'lp-message', this.t('Could not find this project in the library.', '未能在仓库中找到这个项目。'));
		notice.setAttribute('role', 'alert');
		this.content.prepend(notice);
	}, 60_000));
	private homeScroll = 0;
	private linkedProjects = new Set<string>();
	private activeProjects = new Set<string>();
	private readingActivity = false;
	private visible = false;
	private usage?: { key: string; view: StudioProjectUsage };
	private runtimeDependencies?: { key: string; view: ReturnType<typeof projectRuntimeDependencyView> };
	private readonly selectedStoreUpdate = this._register(new MutableDisposable<ReturnType<typeof storeUpgradeControl>>());
	private readonly botModal = this._register(new MutableDisposable<{ key: string; dispose(): void }>());

	get hasBotModal(): boolean { return !!this.botModal.value; }
	closeBotModal(): void { this.botModal.clear(); }

	constructor(private readonly t: LaunchpadLabel, private readonly actions: LibraryActions, private readonly navigationChanged?: () => void) {
		super();
		const rail = element('aside', 'lp-rail lp-library-index');
		rail.hidden = true;
		const index = this.indexButton = button('', 'list-tree', () => toggleIndex(!!rail.hidden), 'lp-tool');
		index.title = index.ariaLabel = t('Project index', '项目索引');
		index.setAttribute('aria-expanded', 'false');
		const toggleIndex = (show: boolean) => {
			rail.hidden = !show;
			index.setAttribute('aria-expanded', String(show));
			if (show) { help.focus(); }
		};
		this._register(addDisposableListener(this.element.ownerDocument, 'pointerdown', e => {
			if (!rail.hidden && e.target instanceof Node && !rail.contains(e.target) && !index.contains(e.target)) { toggleIndex(false); }
		}, true));
		rail.addEventListener('click', event => {
			if ((event.target as Element).closest('.lp-index-row,.lp-variants-toggle')) { toggleIndex(false); }
		});
		this.element.addEventListener('keydown', event => {
			if (!rail.hidden && event.key === 'Escape') { event.preventDefault(); toggleIndex(false); index.focus(); }
		});
		this.search.type = 'search'; this.search.placeholder = t('Find a project', '查找项目'); this.search.setAttribute('aria-label', this.search.placeholder);
		this.search.addEventListener('input', () => this.selectFilter(this.filter));
		this.quickFilter = button('', 'filter', () => {
			const revision = this.actionRevision;
			this.actions.contextMenu.showContextMenu({
				getAnchor: () => this.quickFilter,
				getActions: () => [...this.filterButtons].filter(([, item]) => !item.hidden).map(([id, item]) => {
					const label = id === 'all' ? t('All projects', '全部项目') : id === 'source' ? t('Development source', '开发源码') : item.textContent!;
					return toAction({ id: 'studio.library.filter.' + id, label, checked: this.filter === id, enabled: !item.disabled,
						run: () => { if (revision === this.actionRevision && !item.hidden && !item.disabled) { this.selectFilter(id); } } });
				}),
			});
		}, 'lp-quick-filter');
		this.quickFilter.setAttribute('aria-haspopup', 'menu');
		const field = element('div', 'lp-search-field'); field.append(icon('search'), this.search, this.quickFilter);
		const railHeading = element('div', 'lp-rail-heading');
		const hover: IDelayedHoverOptions = {
			id: 'studio.library.statusGuide', content: this.statusGuide(),
			position: { hoverPosition: HoverPosition.RIGHT }, appearance: { showPointer: true },
			persistence: { hideOnHover: false },
		};
		const help = button('', 'question', () => { actions.hoverService.showInstantHover({ ...hover, target: help, trapFocus: true }, true); }, 'lp-rail-help');
		help.setAttribute('aria-label', t('Project status guide', '项目状态说明'));
		this._register(actions.hoverService.setupDelayedHover(help, hover));
		railHeading.append(element('h2', '', t('Library', '仓库')), help);
		rail.append(railHeading, this.index);
		const addFilter = (id: string, label: string) => {
			const b = button(label, '', () => this.selectFilter(id), 'lp-filter-btn');
			b.dataset.id = id; b.dataset.label = label; this.filterButtons.set(id, b); this.filters.append(b);
			return b;
		};
		addFilter('all', t('All', '全部'));
		this.updatesButton = addFilter('updates', t('Updates', '有更新'));
		this.updateCount = element('span', 'lp-filter-count');
		this.updateCount.hidden = true;
		this.updateCount.setAttribute('aria-hidden', 'true');
		this.updatesButton.append(this.updateCount);
		this.updatesButton.hidden = true;
		for (const [id, label] of [['source', t('Source', '源码')], ['installed', t('Installed', '已安装')],
			['instances', t('Bot instances', 'Bot 分身')], ['folder', t('Folders', '文件夹')], ['running', t('Running', '正在运行')]]) {
			addFilter(id, label);
		}
		this.categoryButton = addFilter('product', ''); this.categoryButton.hidden = true;
		const heading = element('div', 'lp-library-heading'), manage = element('div', 'lp-library-actions');
		this.createButton = button(t('New project', '新建项目'), 'add', actions.create, 'lp-primary'); this.createButton.disabled = true;
		this.importButton = button(t('Import project', '导入项目'), 'folder-opened', actions.importProjects, 'lp-outline');
		manage.append(field, this.importButton, this.createButton);
		const title = this.headingTitle;
		title.append(index, element('h1', '', t('Project library', '项目仓库')));
		heading.append(title, manage);
		const options = element('div', 'lp-library-options'), views = element('div', 'lp-library-views');
		views.setAttribute('role', 'group');
		views.ariaLabel = t('Project layout', '项目布局');
		const setLayout = (list: boolean) => {
			this.element.classList.toggle('lp-list-view', list);
			cards.setAttribute('aria-pressed', String(!list));
			rows.setAttribute('aria-pressed', String(list));
		};
		const view = (label: string, glyph: string, list: boolean) => {
			const control = button('', glyph, () => {
				setLayout(list);
				actions.setListView?.(list);
			}, 'lp-tool');
			control.ariaLabel = control.title = label;
			return control;
		};
		const cards = view(t('Card view', '卡片视图'), 'editor-layout', false);
		const rows = view(t('List view with full paths', '列表视图，显示完整路径'), 'list-unordered', true);
		views.append(cards, rows);
		options.append(this.filters, views);
		setLayout(!!actions.listView);
		const status = element('p', 'lp-library-loading-status', t('Loading projects…', '正在加载项目…'));
		status.setAttribute('role', 'status');
		const skeleton = element('div', 'lp-library-skeleton'), caption = element('div', 'lp-caption');
		skeleton.setAttribute('aria-hidden', 'true');
		caption.append(element('span', 'lp-library-skeleton-title'), element('span', 'lp-library-skeleton-meta'));
		skeleton.append(element('div', 'lp-library-skeleton-cover'), caption);
		this.loading.append(status, skeleton); this.loading.hidden = true;
		this.toolbar.append(heading, options); this.shelf.append(this.toolbar, this.loading, this.content);
		this.element.append(rail, this.shelf);
	}

	/** The sidebar can check installed copies without mounting the library or decoding its covers. */
	watchStoreUpdates(projects: Iterable<LaunchpadProject>, scope: string | undefined): void {
		const targets = new Map<string, LaunchpadProject>();
		if (scope !== undefined && this.actions.readStoreUpdate && this.actions.storeAvailable?.() !== false) {
			for (const p of projects) {
				if (p.storeImported && p.version && p.uri.startsWith('file:') && !p.previewOnly && !p.builtin && !p.managed && !p.missing && !p.remote) {
					targets.set(p.uri, p);
				}
			}
		}
		const sameCopy = (uri: string, p: LaunchpadProject) => {
			const previous = this.storeUpdateTargets.get(uri);
			return scope === this.storeUpdateScope && previous?.version === p.version && previous?.projectId === p.projectId;
		};
		if (scope === this.storeUpdateScope && targets.size === this.storeUpdateTargets.size && Array.from(targets).every(([uri, p]) => sameCopy(uri, p))) { return; }
		const retained = new Map<string, string>();
		for (const [uri, version] of this.storeUpdates) {
			const project = targets.get(uri);
			if (project && sameCopy(uri, project)) { retained.set(uri, version); }
		}
		this.storeUpdateScope = scope;
		this.storeUpdateTargets = targets;
		this.publishStoreUpdates(retained);
		this.refreshStoreUpdates();
	}

	private publishStoreUpdates(updates: Map<string, string>): void {
		if (updates.size === this.storeUpdates.size && Array.from(updates).every(([uri, version]) => this.storeUpdates.get(uri) === version)) { return; }
		for (const [uri, version] of updates) {
			const project = this.storeUpdateTargets.get(uri);
			if (project && version !== this.storeUpdates.get(uri)) { this.actions.storeUpdateAvailable?.(project, version); }
		}
		this.storeUpdates = updates;
		this.updatesButton.hidden = !updates.size && this.filter !== 'updates';
		this.updateCount.textContent = updates.size > 99 ? '99+' : String(updates.size);
		this.updateCount.hidden = !updates.size;
		const label = this.t(updates.size === 1 ? 'Updates, 1 project' : `Updates, ${updates.size} projects`, updates.size === 1 ? '有更新，1 个项目' : `有更新，${updates.size} 个项目`);
		this.updatesButton.setAttribute('aria-label', label);
		this.updatesButton.title = label;
		this.actions.storeUpdateCountChanged?.(updates.size);
		if (this.selected) { this.selectedStoreUpdate.value?.update(updates.get(this.selected)); }
		for (const [uri, label] of this.updateLabels) { this.updateVersionLabel(label, uri); }
	}

	private async updateAll(): Promise<void> {
		const install = this.actions.installStoreUpdate;
		if (!install || this.updatingAll) { return; }
		const projects = Array.from(this.storeUpdateTargets).filter(([uri]) => this.storeUpdates.has(uri));
		if (!projects.length) { return; }
		this.updatingAll = true;
		if (this.updateAllButton) { this.updateAllButton.disabled = true; setActionLoading(this.updateAllButton, true); }
		try { await Promise.all(projects.map(([, project]) => install(project, false).catch(() => undefined))); }
		finally {
			this.updatingAll = false;
			if (this.updateAllButton) { this.updateAllButton.disabled = false; setActionLoading(this.updateAllButton, false); }
			this.refreshStoreUpdates();
		}
	}

	private updateVersionLabel(label: HTMLElement, uri: string): void {
		const version = displayVersion(this.storeUpdates.get(uri));
		label.hidden = !version;
		label.textContent = version ? this.t(`Update available · ${version}`, `可更新至 ${version}`) : '';
	}

	refreshStoreUpdates(): void {
		++this.storeUpdateRevision;
		if (this.launchpadVisible && this.storeUpdateTargets.size) { this.storeUpdateRefresh.schedule(); }
		else { this.storeUpdateRefresh.cancel(); }
	}

	private async readStoreUpdates(): Promise<void> {
		const revision = this.storeUpdateRevision;
		const targets = this.storeUpdateTargets;
		const read = this.actions.readStoreUpdate;
		if (!read || !this.launchpadVisible || !targets.size) { return; }
		const results = await Promise.all(Array.from(targets, async ([uri, project]) =>
			[uri, await read(project).catch(() => this.storeUpdates.get(uri))] as const));
		if (this._store.isDisposed || revision !== this.storeUpdateRevision) { return; }
		const updates = new Map<string, string>();
		for (const [uri, version] of results) { if (version) { updates.set(uri, version); } }
		const membershipChanged = this.storeUpdates.size !== updates.size || Array.from(updates.keys()).some(uri => !this.storeUpdates.has(uri));
		this.publishStoreUpdates(updates);
		if (membershipChanged && this.filter === 'updates' && !this.detailOpen && !this.selectedGroup) { this.render(); }
		this.storeUpdateRefresh.schedule(60_000);
	}

	update(recent: LaunchpadProject[], windows: LaunchpadProject[], canCreate: boolean, actionScope: string, category?: LibraryProjectCategory, builtinProjects: LaunchpadProject[] = [], loading = false, preview = false, workspaceOwner?: string, appearance?: LibraryAppearance, remoteRows?: LibraryAppearance['remoteRows']): void {
		this.createButton.disabled = loading || preview || !canCreate;
		this.importButton.disabled = loading || preview;
		const wasLoading = !this.loading.hidden;
		if (actionScope !== this.actionScope || workspaceOwner !== this.workspaceOwner) {
			this.expansion.clear(); this.filteredExpansion.clear(); this.selectedGroup = undefined;
		}
		const libraryChanged = preview !== this.preview || workspaceOwner !== this.workspaceOwner || appearance?.key !== this.appearance?.key || loading && !wasLoading;
		if (libraryChanged || actionScope !== this.actionScope) {
			++this.actionRevision;
			if (libraryChanged) { this.selectedGroup = undefined; ++this.localActionRevision; this.detailActionStates.clear(); }
			else { this.detailActionStates.delete('account'); }
			this.updateDetailActions = undefined;
			this.pendingSelection = undefined;
			this.activeProjects.clear();
		}
		this.actionScope = actionScope;
		this.workspaceOwner = workspaceOwner;
		this.preview = preview;
		this.appearance = appearance;
		this.remoteRows = remoteRows;
		if (wasLoading !== loading) {
			this.loading.hidden = !loading;
			if (loading) {
				this.categoryButton.hidden = true;
				this.projectUsage();
				this.projects = new Map();
				this.statusRows.clear();
				this.cards.clear();
				this.contentControls.clear();
				this.indexControls.clear();
				this.index.replaceChildren();
				this.content.replaceChildren();
				this.content.setAttribute('aria-busy', 'true');
				this.render();
			} else { this.content.removeAttribute('aria-busy'); }
		}
		if (loading) {
			this.watchStoreUpdates([], undefined);
			this.published.update([], '', undefined, () => {}); this.originals.clear(); this.signature = ''; return;
		}
		const signature = JSON.stringify([recent, windows, actionScope, workspaceOwner, category, builtinProjects, preview, appearance?.key, appearance?.categoryLabel, remoteRows]);
		if (signature === this.signature) { this.readPublished(); return; }
		this.signature = signature; this.history = new Set(recent.map(p => p.uri));
		this.category = category;
		this.linkedProjects = new Set(category?.projectUris);
		this.categoryButton.textContent = category?.label ?? appearance?.categoryLabel ?? '';
		if (!category && this.filter === 'product') {
			this.filter = 'all';
			if (this.element.ownerDocument.activeElement === this.categoryButton) { this.filterButtons.get('all')?.focus(); }
		}
		this.categoryButton.hidden = !this.categoryButton.textContent;
		this.categoryButton.disabled = !category;
		const previously = this.projects;
		this.projects = new Map(recent.map(p => [p.uri, p]));
		for (const p of windows) { if (!this.projects.has(p.uri)) { this.projects.set(p.uri, p); } }
		for (const p of builtinProjects) { this.projects.set(p.uri, p); }
		this.watchStoreUpdates(this.projects.values(), preview ? undefined : JSON.stringify([actionScope, workspaceOwner]));
		this.originals = new Map(this.projects);
		this.readPublished();
		this.applyPublished();
		for (const uri of this.activeProjects) {
			const current = this.projects.get(uri), prior = previously.get(uri);
			if (!current || current.missing || current.projectId !== prior?.projectId || current.distribution !== prior?.distribution || current.managed !== prior?.managed) {
				this.activeProjects.delete(uri);
			}
		}
		if (this.pendingSelection && this.projects.has(this.pendingSelection)) { this.show(this.pendingSelection); }
		else if (this.selected && !this.projects.has(this.selected)) { this.show(); }
		else {
			const rail = this.index.scrollTop, shelf = this.shelf.scrollTop;
			this.render(); this.index.scrollTop = rail; this.shelf.scrollTop = shelf;
		}
	}

	private readPublished(): void {
		const key = this.appearance?.key;
		this.published.update([...this.originals.values()].flatMap(p => !this.preview && !p.previewOnly && !p.builtin && !p.managed && p.projectId ? [p.projectId] : []),
			`${key ?? ''}/${this.workspaceOwner ?? ''}/${this.actionScope}`, this.actions.readPublished, (result, ids) => {
				if (this._store.isDisposed) { return; }
				if (key && result) { this.actions.rememberPublished?.(key, result, ids); }
				const previous = this.projects;
				this.applyPublished();
				// Keep focus, decoded images and scroll position when verification confirms the same cards.
				for (const [uri, p] of this.projects) {
					const old = previous.get(uri);
					if (!old || old.name !== p.name || old.avatarUrl !== p.avatarUrl || old.published !== p.published || old.developerName !== p.developerName ||
						old.publishedCoverKey !== p.publishedCoverKey || old.artwork?.accentColor !== p.artwork?.accentColor ||
						old.artwork?.backgroundColor !== p.artwork?.backgroundColor || uri === this.selected && old.listingStatus !== p.listingStatus) {
						this.render(); break;
					}
				}
			});
	}

	private applyPublished(): void {
		this.projects = new Map([...this.originals].map(([uri,p]) => {
			const id = !p.builtin && !p.managed ? p.projectId ?? p.previewProjectId : undefined;
			const cached = id && this.appearance && Object.hasOwn(this.appearance.listings, id) ? this.appearance.listings[id] : undefined;
			const info = id && this.published.status(id) === 'unknown' ? cached : this.published.get(id);
			if (!info) { return [uri, p.projectId && !p.builtin && !p.managed && !this.preview && this.actions.readPublished && this.actions.storeAvailable?.() !== false ? { ...p, listingStatus: this.published.status(p.projectId) } : p]; }
			return [uri, { ...p, name: info.name, developerName: info.developerName, avatarUrl: info.avatarUrl || p.avatarUrl, published: true, publishedCoverKey: info.coverKey,
				artwork: { entries: [info.avatarUrl], accentColor: info.accentColor, backgroundColor: info.backgroundColor } }];
		}));
		this.variants = libraryVariants([...this.projects.values()].filter(p => !p.builtin), this.t);
	}

	private selectFilter(id: string): void {
		this.filter = id;
		this.filteredExpansion.clear();
		this.pendingSelection = this.selected = this.selectedGroup = undefined;
		this.shelf.scrollTop = this.index.scrollTop = 0;
		this.render();
	}

	showUpdates(): void {
		this.search.value = '';
		this.selectFilter('updates');
	}

	leaveUpdates(): void {
		if (this.filter === 'updates') { this.resetFilters(); }
	}

	private get indexExpansion(): Map<string, boolean> {
		return this.search.value.trim() || this.filter !== 'all' ? this.filteredExpansion : this.expansion;
	}

	resetFilters(): void {
		this.homeScroll = this.shelf.scrollTop = 0;
		this.filteredExpansion.clear();
		if (this.search.value || this.filter !== 'all') { this.search.value = ''; this.filter = 'all'; this.render(); }
	}

	setIndexHost(host?: HTMLElement): void {
		const parent = host ?? this.headingTitle;
		if (this.indexButton.parentElement !== parent) { parent.prepend(this.indexButton); }
	}

	back(): void {
		const uri = this.selected;
		const group = uri && this.selectedGroup;
		if (group) {
			this.showGroup(group);
			this.shelf.scrollTop = this.groupScroll;
		} else { this.show(); }
		if (uri) {
			this.cards.get(uri)?.focus({ preventScroll: true });
		}
	}

	show(uri?: string, resetGroup = false): void {
		if (uri && this.selectedGroup && !this.selected) { this.groupScroll = this.shelf.scrollTop; }
		if (resetGroup) { this.selectedGroup = undefined; }
		// Imported folders arrive with the debounced native history snapshot, not the picker result.
		if (uri && !this.projects.has(uri)) {
			if (!this.selected && !this.selectedGroup && !this.pendingSelection) { this.homeScroll = this.shelf.scrollTop; }
			this.pendingSelection = uri;
			this.openingDeadline.schedule();
			this.selected = this.selectedGroup = undefined;
			this.shelf.scrollTop = 0;
			this.render();
			return;
		}
		if (!this.pendingSelection && uri === this.selected && (!!uri || !this.selectedGroup)) { return; }
		if (!this.selected && !this.selectedGroup && !this.pendingSelection) { this.homeScroll = this.shelf.scrollTop; }
		this.pendingSelection = undefined;
		const project = uri ? this.projects.get(uri) : undefined;
		if (project) {
			this.indexExpansion.set(project.builtin ? 'builtin' : 'projects', true);
			this.indexExpansion.set(this.variantGroupKey(this.parentProject(project) ?? project), true);
		}
		if (!uri) { this.selectedGroup = undefined; }
		this.selected = uri; this.render();
		this.shelf.scrollTop = uri ? 0 : this.homeScroll;
		if (uri) { this.contentControls.get('detail:' + uri)?.focus({ preventScroll: true }); }
	}

	private manage(p: LaunchpadProject, origin: HTMLElement, point?: { x: number; y: number }): void {
		const t = this.t;
		const preview = this.preview || p.previewOnly;
		const scopeKey = this.appearance?.key;
		const revision = this.actionRevision;
		const icons: Record<string, string> = { details: 'info', open: 'folder-opened', openInNewWindow: 'open-in-window', workbench: 'layout', removeWorkbench: 'close', pin: 'pin', unpin: 'pinned', reveal: 'folder', copyPath: 'copy', forget: 'close' };
		const action = (id: string, label: string, run: () => void) => toAction({ id: `studio.library.${id}`, label, class: icons[id] ? 'codicon codicon-' + icons[id] : undefined, run: () => {
			if (revision === this.actionRevision && this.loading.hidden && this.projects.has(p.uri)) { run(); }
		} });
		const items: IAction[] = [action('details', t('View details', '查看详情'), () => this.show(p.uri)),
			action('open', preview ? t('Open project', '打开项目') : this.actions.openLabel?.(p) ?? openProjectLabel(p, t), () => preview ? this.actions.openPreview?.(p, scopeKey) : this.actions.project(p))];
		if (preview) {
			this.actions.contextMenu.showContextMenu({ getMenuClassName: () => 'studio-workbench-menu', getAnchor: () => point ?? origin, getActions: () => items, autoSelectItem: !point });
			return;
		}
		if (this.actions.openInNewWindow && p.windowId !== undefined && !p.remote && !p.missing) {
			items.push(action('openInNewWindow', t('Open in new window', '在新窗口中打开'), () => this.actions.openInNewWindow?.(p)));
		}
		for (const item of this.actions.workbenchActions?.(p) ?? []) { items.push(action(item.id, item.label, () => item.open(origin))); }
		if (!p.builtin && !p.remote && this.actions.setPinned) {
			const pinned = !!p.pinnedAt;
			items.push(action(pinned ? 'unpin' : 'pin', this.pinLabel(p), () => this.actions.setPinned!(p, !pinned)));
		}
		items.push(new Separator());
		if (this.actions.reveal && p.uri.startsWith('file:') && !p.missing) { items.push(action('reveal', t('Show in file manager', '在文件管理器中显示'), () => this.actions.reveal?.(p))); }
		items.push(action('copyPath', p.remote ? t('Copy project link', '复制项目链接') : t('Copy path', '复制路径'), () => this.actions.copyPath(p)));
		if (!p.builtin && (p.managed || this.history.has(p.uri)) && (this.actions.canRemove?.(p) ?? true)) {
			const label = p.remote ? t('Remove from library', '从项目仓库移除') : p.managed ? t('Remove folder Bot…', '移除分身…') : t('Remove from history…', '移除打开记录…');
			items.push(new Separator(), action('forget', label, () => this.actions.remove(p)));
		}
		this.actions.contextMenu.showContextMenu({ getMenuClassName: () => 'studio-workbench-menu', getAnchor: () => point ?? origin, getActions: () => items, autoSelectItem: !point });
	}

	private bindMenu(row: HTMLButtonElement, p: LaunchpadProject): void {
		row.addEventListener('contextmenu', e => {
			e.preventDefault(); e.stopPropagation(); row.focus({ preventScroll: true });
			this.manage(p, row, e.button === 2 ? { x: e.clientX, y: e.clientY } : undefined);
		});
		row.addEventListener('keydown', e => {
			if (!e.ctrlKey && !e.metaKey && !e.altKey && (e.key === 'ContextMenu' && !e.shiftKey || e.shiftKey && e.key === 'F10')) { e.preventDefault(); e.stopPropagation(); this.manage(p, row); }
		});
	}

	private statusGuide(): HTMLElement {
		const t = this.t;
		const list = element('ul', 'lp-status-guide');
		const item = (state: 'open' | 'running' | 'linked', label: string, detail?: string) => {
			const row = element('li'), dot = element('span', `lp-index-dot lp-index-dot-${state}`);
			dot.setAttribute('aria-hidden', 'true');
			const text = element('div'); text.append(element('strong', '', label));
			if (detail) { text.append(element('p', '', detail)); }
			row.append(dot, text); list.append(row);
		};
		item('open', t('Blue: project is open', '蓝点：项目已打开'));
		item('running', t('Green: a task is running', '绿点：任务正在运行'), t('Replaces the blue dot while a task runs.', '运行时替代蓝点。'));
		item('linked', t('Orange: Bot linked to chat', '橙点：已加入对话的 Bot'), t(
			'In Studio Enhanced, this Bot has been added to your IM contacts. The dot does not indicate online status. The Bot runs locally and goes offline when Studio is closed.',
			'这个 Bot 已添加到增强版的 IM 通讯录，可以在 IM 中直接发消息。橙点不代表在线；Bot 在本机运行，关闭 Studio 后会离线。',
		));
		return list;
	}

	async refreshActivity(): Promise<void> {
		if (this.preview || !this.actions.readActivity || this.readingActivity || !this.projects.size) { return; }
		const projects = this.projects;
		const scope = this.actionScope;
		const candidates = [...projects.values()].filter(p => !p.previewOnly && !p.missing && (p.projectId || p.managed))
			.map(({ uri, projectId, distribution, managed }) => ({ uri, projectId, distribution, managed }));
		this.readingActivity = true;
		try {
			const active = candidates.length ? await this.actions.readActivity(candidates) : [];
			if (!Array.isArray(active) || this.projects !== projects || scope !== this.actionScope || !this.loading.hidden || !this.element.isConnected) { return; }
			const next = new Set(active.filter(uri => projects.has(uri)));
			if (next.size === this.activeProjects.size && [...next].every(uri => this.activeProjects.has(uri))) { return; }
			this.activeProjects = next;
			if (this.filter === 'running') { this.render(true); }
			else { this.updateIndexStatuses(); }
		} catch { /* Retain the previous snapshot if the extension host is temporarily unavailable. */ }
		finally { this.readingActivity = false; }
	}

	private trackIndexStatus(row: HTMLButtonElement, projects: LaunchpadProject[]): void {
		const current = this.statusRows.get(row);
		if (current) {
			current.projects = projects;
			return;
		}
		const status = element('span', 'lp-index-status');
		status.setAttribute('aria-hidden', 'true');
		row.append(status);
		this.statusRows.set(row, { projects, status });
	}

	private updateIndexStatuses(): void {
		const t = this.t;
		for (const [row, { projects, status }] of this.statusRows) {
			const dots: { state: string; label: string }[] = [];
			if (projects.some(p => !p.missing && this.activeProjects.has(p.uri))) { dots.push({ state: 'running', label: t('Task running', '任务正在运行') }); }
			else if (projects.some(p => p.windowId !== undefined)) { dots.push({ state: 'open', label: t('Open', '已打开') }); }
			if (projects.some(p => !p.missing && this.linkedProjects.has(p.uri))) { dots.push({ state: 'linked', label: t('Bot linked to chat', 'Bot 已加入对话') }); }
			const description = dots.map(dot => dot.label).join(' · ');
			if (row.getAttribute('aria-description') === (description || null)) { continue; }
			if (description) { row.setAttribute('aria-description', description); }
			else { row.removeAttribute('aria-description'); }
			status.replaceChildren(...dots.map(({ state, label }) => {
				const dot = element('span', `lp-index-dot lp-index-dot-${state}`);
				dot.title = label;
				return dot;
			}));
		}
	}

	private detailActions(project: LaunchpadProject, source: DetailActionSource): DetailActionState | undefined {
		if (project.builtin) { this.detailActionStates.delete(source); return; }
		if (source === 'account' && !this.actionScope) { this.detailActionStates.delete(source); return; }
		const target = [project.uri, project.missing, project.managed];
		const key = JSON.stringify(source === 'local' ? target : [...target, project.kind, project.projectType, project.distribution, this.actionScope]);
		let state = this.detailActionStates.get(source);
		if (!state || state.key !== key) {
			state = { key, items: [] };
			this.detailActionStates.set(source, state);
		}
		const pending = !state.loading && this.actions.detailActions?.(project, source);
		if (pending) {
			const current = state;
			current.loading = true;
			void pending.then(items => {
				if (items && this.detailActionStates.get(source) === current) {
					current.items = items;
					this.updateDetailActions?.();
				}
			}).catch(() => undefined).finally(() => { current.loading = false; });
		}
		return state;
	}

	private detailActionGroup(project: LaunchpadProject, source: DetailActionSource, label: string, defaultIcon: string, alwaysVisible = false) {
		const { group, controls } = projectDetailActionGroup(document, label);
		const revision = this.actionRevision;
		let rendered: string | undefined;
		let dynamicButtons: HTMLButtonElement[] = [];
		return {
			group,
			controls,
			update: (items: readonly LibraryDetailAction[] = []) => {
				const signature = JSON.stringify(items);
				if (rendered === signature) { return; }
				rendered = signature;
				const focused = dynamicButtons.find(action => action === controls.ownerDocument.activeElement)?.dataset.key;
				const buttons = items.map(item => {
					const key = `action:${source}:${source === 'local' ? this.localActionRevision : revision}:${project.uri}:${item.id}`;
					const action = button(item.label, item.id === 'create-folder-bot' ? studioBotIcon : item.icon ?? defaultIcon, () => {
						if (revision !== this.actionRevision || this.runningActions.has(key)) { return; }
						this.runningActions.add(key);
						action.disabled = true;
						void Promise.resolve(this.actions.runDetailAction?.(project, item.id)).finally(() => {
							this.runningActions.delete(key);
							if (revision === this.actionRevision && this.selected === project.uri) { this.render(); }
						});
					}, 'studio-project-action lp-outline');
					action.disabled = this.runningActions.has(key);
					this.trackControl(action, key);
					action.dataset.detailAction = item.id;
					return action;
				});
				for (const action of dynamicButtons) {
					const key = action.dataset.key;
					if (key && this.contentControls.get(key) === action) { this.contentControls.delete(key); }
					action.remove();
				}
				controls.append(...buttons);
				group.hidden = !alwaysVisible && !controls.childElementCount;
				dynamicButtons = buttons;
				if (focused) { buttons.find(action => action.dataset.key === focused)?.focus({ preventScroll: true }); }
			},
		};
	}

	private folderBotHint(project: LaunchpadProject): HTMLElement {
		const t = this.t;
		const hint = element('aside', 'lp-folder-bot-hint');
		hint.setAttribute('role', 'note');
		const text = element('div');
		const title = element('strong', '', t('Try opening this folder with a Bot', '推荐用 Bot 打开此文件夹'));
		const message = element('p', '', t('Choose a Bot to help organize files, summarize documents, or review code.', '根据任务选择合适的 Bot，帮你整理文件、总结文档或审查代码。'));
		if (this.actions.openStore && this.actions.storeAvailable?.() !== false) {
			const link = element('a', '', t('Browse the Store', '去商店找找'));
			link.href = '#lp-page-store';
			this.trackControl(link, 'folder-bot-store:' + project.uri);
			link.addEventListener('click', event => { event.preventDefault(); this.actions.openStore?.(); });
			message.append(t(' Need a different Bot? ', '没有合适的 Bot？'), link);
		}
		text.append(title, message);
		hint.append(icon(studioBotIcon), text);
		return hint;
	}

	private parentProject(project: LaunchpadProject): LaunchpadProject | undefined {
		const parent = project.parentUri ? this.projects.get(project.parentUri) : undefined;
		return parent && !parent.parentUri ? parent : undefined;
	}

	private pinLabel(project: LaunchpadProject): string {
		return project.pinnedAt ? this.t('Unpin', '取消固定') : this.t('Pin', '固定');
	}

	private variantGroupKey(project: LaunchpadProject): string {
		return `variants:library:${project.name}`;
	}

	private showGroup(selection: LibraryGroupSelection): void {
		if (!this.selected && !this.selectedGroup) { this.homeScroll = this.shelf.scrollTop; }
		this.pendingSelection = this.selected = undefined;
		this.selectedGroup = selection;
		this.render(); this.shelf.scrollTop = 0;
	}

	private projectTags(project: LaunchpadProject) {
		const t = this.t;
		let state: string | undefined;
		if (project.missing) { state = t('Not found', '路径失效'); }
		else if (project.windowId !== undefined) { state = project.dirty ? t('Unsaved', '未保存') : t('Open', '已打开'); }
		const purpose = projectPurpose(project, t);
		const copy = project.distribution || project.remote ? edition(project, t) : undefined;
		return {
			purpose,
			edition: copy !== purpose ? copy : undefined,
			listing: project.published ? listingLabel('listed', t) : undefined,
			version: displayVersion(project.version),
			state,
		};
	}

	private projectCaption(project: LaunchpadProject): HTMLElement {
		const name = element('span', 'lp-project-name', project.name);
		const caption = element('span', 'lp-caption');
		const identity = element('span', 'lp-card-identity');
		identity.append(name);
		const { purpose, edition: copy, version, state } = this.projectTags(project);
		if (version) { identity.append(element('small', 'lp-card-version', version)); }
		if (this.storeUpdateTargets.has(project.uri)) {
			const update = element('small', 'lp-card-update');
			this.updateLabels.set(project.uri, update);
			this.updateVersionLabel(update, project.uri);
			identity.append(update);
		}
		if (state) { identity.append(element('small', 'lp-state', state)); }

		const tags = element('span', 'lp-card-tags');
		tags.append(element('small', 'lp-purpose', purpose));
		if (copy) { tags.append(element('span', 'lp-edition', copy)); }
		if (project.published) {
			const developer = element('small', 'lp-card-developer', this.t('Developer', '开发者'));
			developer.append(' ', element('bdi', '', project.developerName ?? this.t('Not provided', '未提供')));
			tags.append(developer);
		}

		const location = element('span', 'lp-card-location');
		const path = element('small', 'lp-variant-location');
		const variant = this.variants.get(project.uri)?.location;
		const parts = project.path.split(/[\\/]/).filter(Boolean);
		const tail = parts.length > 2 && project.path.length > 36 ? ['…', ...parts.slice(-2)].join(project.path.includes('\\') ? '\\' : '/') : project.path;
		const short = project.builtin ? this.t('Built-in project', '内置项目') : variant ?? tail;
		const value = element('bdi', '', short);
		value.dir = 'ltr';
		path.append(value);
		location.append(icon(project.builtin ? 'package' : project.remote ? 'remote' : 'folder'), path);
		if (short !== project.path) { location.append(element('small', 'lp-full-path', project.path)); }
		caption.append(identity, tags, location);
		return caption;
	}

	static indexRow(p: LaunchpadProject, t: LaunchpadLabel, layout: 'root' | 'child' | 'shortcut' | 'instance' | 'entry', select: (event: MouseEvent) => void,
		{ parent, variant, location, showType = true }: { parent?: LaunchpadProject; variant?: LibraryVariant; location?: string; showType?: boolean } = {}): HTMLButtonElement {
		const child = layout === 'child', shortcut = layout === 'shortcut';
		const copy = edition(p, t), version = displayVersion(p.version);
		const prefix = parent && !(layout === 'entry' && p.managed) ? parent.name + ' · ' : '';
		const shortName = prefix && p.name.startsWith(prefix) ? p.name.slice(prefix.length) || p.name : p.name;
		const name = child && !p.managed ? copy : shortName;
		const row = button('', '', select, 'lp-index-row');
		const caption = element('span', 'lp-index-caption');
		const label = element('span', 'lp-project-name lp-ellipsis', name);
		caption.append(label);
		if (child) {
			const glyph = p.remote ? 'remote' : p.distribution === 'release' ? 'package' : p.distribution === 'download' ? 'cloud-download' : p.distribution === 'source' ? 'code' : undefined;
			row.append(glyph && !p.managed ? icon(glyph) : projectMark(p));
			if (!p.managed) { label.classList.add('lp-edition'); }
			if (location) { caption.append(element('small', 'lp-variant-location lp-ellipsis', location)); }
			if (p.managed && showType) { caption.append(element('small', 'lp-purpose lp-ellipsis', t('Instance', '分身'))); }
			if (!p.managed && version) { caption.append(element('small', 'lp-card-version lp-ellipsis', version)); }
		} else {
			if (layout === 'entry' && (parent || p.managed)) { row.append(parent ? projectMark(parent) : icon('folder')); }
			row.append(projectMark(p));
			if (layout === 'entry') {
				if (location) { caption.append(element('small', 'lp-variant-location lp-ellipsis', location)); }
			} else if (layout === 'instance' || shortcut && p.managed) {
				caption.classList.add('lp-instance-context');
				caption.append(element('small', 'lp-ellipsis', parent?.name ?? p.path));
			} else if (shortcut && variant) {
				const hint = [showType || p.distribution ? copy : undefined, version, location].filter(Boolean).join(' · ');
				if (hint) { caption.append(element('small', 'lp-purpose lp-ellipsis', hint)); }
			} else if (showType) {
				caption.append(element('small', 'lp-purpose lp-ellipsis', projectPurpose(p, t)));
			}
		}
		row.append(caption);
		const fullName = !child && layout !== 'entry' && parent ? prefix + shortName : p.name;
		const description = [fullName, copy, version, variant?.location].filter(Boolean).join(' · ');
		row.setAttribute('aria-label', variant || child && !p.managed ? description : fullName);
		row.title = [description, p.path].filter(Boolean).join('\n');
		return row;
	}

	private indexLine(p: LaunchpadProject, layout: 'root' | 'child' | 'shortcut' | 'instance', location?: string): HTMLElement {
		const shortcut = layout === 'shortcut';
		const row = LaunchpadLibrary.indexRow(p, this.t, layout, () => this.show(p.uri), { parent: this.parentProject(p), variant: this.variants.get(p.uri), location });
		const line = element('div', 'lp-index-line'); line.append(row);
		this.trackControl(row, (shortcut ? 'shortcut:' : 'index:') + p.uri, this.indexControls);
		if (p.uri === this.selected) { row.setAttribute('aria-current', 'page'); }
		this.trackIndexStatus(row, [p]);
		this.bindMenu(row, p);
		if (!this.preview && !p.previewOnly && !p.builtin && !p.remote && this.actions.setPinned) {
			const pin = button('', p.pinnedAt ? 'pinned' : 'pin', () => this.actions.setPinned!(p, !p.pinnedAt), 'lp-index-pin');
			this.trackControl(pin, (shortcut ? 'shortcut-pin:' : 'pin:') + p.uri, this.indexControls);
			pin.title = `${this.pinLabel(p)}: ${row.getAttribute('aria-label')}`; pin.setAttribute('aria-label', pin.title);
			this.bindMenu(pin, p); line.append(pin);
		}
		return line;
	}

	private indexSection(key: string, title: string, entries: HTMLElement[]): HTMLElement {
		return LaunchpadLibrary.section(key, title, entries, this.indexExpansion, this.indexExpansion === this.filteredExpansion, 'lp-index-', this.indexControls);
	}

	static section(key: string, title: string, entries: HTMLElement[], expansion: Map<string, boolean>, filtered: boolean, prefix = 'lp-index-', controls?: Map<string, HTMLElement>): HTMLElement {
		const node = element('section', 'lp-index-' + key), heading = element('h3', 'lp-index-section-title');
		const list = element('div', 'lp-index-list'); list.id = prefix + key + '-list';
		const toggle = button('', '', () => {
			const expanded = !!list.hidden;
			expansion.set(key, expanded);
			update(expanded);
		}, 'lp-section-toggle');
		const arrow = icon('chevron-right');
		const update = (expanded: boolean) => {
			list.hidden = !expanded; toggle.setAttribute('aria-expanded', String(expanded));
			arrow.className = 'codicon codicon-chevron-' + (expanded ? 'down' : 'right');
		};
		toggle.dataset.key = 'section:' + key; toggle.setAttribute('aria-controls', list.id);
		controls?.set(toggle.dataset.key, toggle);
		toggle.setAttribute('aria-label', title); node.setAttribute('aria-label', title);
		toggle.append(arrow, element('span', 'lp-ellipsis', title));
		if (key === 'builtin') { toggle.append(element('small', '', String(entries.length))); }
		update(expansion.get(key) ?? (key !== 'builtin' || filtered));
		heading.append(toggle); list.append(...entries); node.append(heading, list);
		return node;
	}

	private indexGroup(group: LibraryGroup, members: LaunchpadProject[], current: boolean, id: number, locations: Map<string, string>): HTMLElement {
		const first = group.roots[0], key = this.variantGroupKey(first);
		const branch = element('div', 'lp-index-branch'), header = element('div', 'lp-index-header');
		const children = element('div', 'lp-index-children'); children.id = 'lp-index-children-' + id;
		const title = button('', '', () => {
			this.indexExpansion.set(key, true);
			this.showGroup(current && this.selectedGroup ? this.selectedGroup : { uri: first.uri });
		}, 'lp-variants-toggle');
		this.trackControl(title, key, this.indexControls); title.id = children.id + '-title'; title.title = group.title;
		title.setAttribute('aria-label', group.title);
		title.append(projectMark(first), element('span', 'lp-project-name lp-ellipsis', group.title));
		const purpose = projectPurpose(first, this.t);
		if (group.roots.every(p => projectPurpose(p, this.t) === purpose)) { title.append(element('small', 'lp-purpose lp-ellipsis', purpose)); }
		if (group.roots.length === 1) { this.bindMenu(title, first); }
		const toggle = button('', '', () => {
			const expanded = !!children.hidden;
			this.indexExpansion.set(key, expanded);
			update(expanded); this.updateIndexStatuses();
		}, 'lp-index-toggle');
		this.trackControl(toggle, 'toggle:' + key, this.indexControls); toggle.setAttribute('aria-controls', children.id);
		const selected = members.some(p => p.uri === this.selected);
		const update = (expanded: boolean) => {
			children.hidden = !expanded;
			toggle.replaceChildren(icon(expanded ? 'chevron-down' : 'chevron-right'));
			toggle.setAttribute('aria-expanded', String(expanded));
			toggle.title = `${expanded ? this.t('Collapse', '收起') : this.t('Expand', '展开')}: ${group.title}`;
			toggle.setAttribute('aria-label', toggle.title);
			if (!this.selected && current || !expanded && selected) { title.setAttribute('aria-current', 'page'); }
			else { title.removeAttribute('aria-current'); }
			this.trackIndexStatus(title, expanded ? [] : members);
		};
		update(this.indexExpansion.get(key) ?? (this.indexExpansion === this.filteredExpansion || selected));
		children.setAttribute('role', 'group'); children.setAttribute('aria-labelledby', title.id);
		for (const p of members.sort(compareLibraryRows)) { children.append(this.indexLine(p, 'child', locations.get(p.uri))); }
		header.append(toggle, title); branch.append(header, children); return branch;
	}

	private renderIndex(groups: LibraryGroup[], rows: LaunchpadProject[], builtins: LaunchpadProject[], current?: LibraryGroup): void {
		this.statusRows.clear();
		this.indexControls.clear();
		const t = this.t, sections: HTMLElement[] = [], entries: HTMLElement[] = [];
		const matching = new Set(rows.map(p => p.uri));
		const locations = new Map<string, string>();
		for (const group of groups) {
			const members = group.projects.filter(p => matching.has(p.uri));
			if (!members.length) { continue; }
			if (group.projects.length === 1) { entries.push(this.indexLine(members[0], 'root')); continue; }
			const seen = new Map<string, LaunchpadProject>();
			for (const p of group.projects) {
				const identity = p.managed ? 'bot:' + p.name : `${edition(p, t)}:${displayVersion(p.version) ?? ''}`;
				const other = seen.get(identity);
				if (other) {
					for (const entry of [other, p]) { locations.set(entry.uri, this.variants.get(entry.uri)?.location ?? entry.path); }
				} else { seen.set(identity, p); }
			}
			entries.push(this.indexGroup(group, members, group === current, entries.length, locations));
		}
		if (this.indexExpansion === this.expansion) {
			if (this.remoteRows?.length) {
				const names = new Set(groups.map(g => g.title));
				for (const { name, entryTypes } of this.remoteRows) {
					if (names.has(name)) { continue; }
					names.add(name);
					const line = element('div', 'lp-index-line'), row = element('div', 'lp-index-row lp-remote-preview');
					const purpose = entryTypes.map(type => typeLabel(type, t)).join(' + ') || t('Remote project', '远程项目');
					row.append(projectTypeMark(entryTypes.length === 1 ? entryTypes[0] : undefined, icon('folder')),
						element('span', 'lp-project-name lp-ellipsis', name), element('small', 'lp-purpose lp-ellipsis', purpose));
					line.append(row); entries.push(line);
				}
			}
			const pinned = rows.filter(p => p.pinnedAt).sort((a, b) => b.pinnedAt! - a.pinnedAt! || a.uri.localeCompare(b.uri));
			if (pinned.length) { sections.push(this.indexSection('pinned', t('Pinned', '已固定'), pinned.map(p => this.indexLine(p, 'shortcut', locations.get(p.uri))))); }
		}
		if (this.filter === 'instances') {
			if (rows.length) { sections.push(this.indexSection('projects', t('Bot instances', 'Bot 分身'), rows.map(p => this.indexLine(p, 'instance')))); }
		} else if (entries.length) { sections.push(this.indexSection('projects', t('My projects', '我的项目'), entries)); }
		if (builtins.length) { sections.push(this.indexSection('builtin', t('Built-in projects', '内置项目'), builtins.map(p => this.indexLine(p, 'root')))); }
		this.index.replaceChildren(...sections);
	}

	private groupFilters(group: LibraryGroup, selection: LibraryGroupSelection) {
		const members = group.projects.map(project => ({ project, tags: this.projectTags(project) }));
		const tags = new Set<string>();
		for (const kind of ['purpose', 'edition', 'listing', 'version', 'state'] as const) {
			for (const member of members) {
				const tag = member.tags[kind];
				if (tag) { tags.add(tag); }
			}
		}
		if (selection.tag && !tags.has(selection.tag)) { selection.tag = undefined; }
		const controls = element('div', 'lp-filters lp-group-filters');
		controls.setAttribute('role', 'group');
		controls.setAttribute('aria-label', this.t('Filter this group', '筛选当前分组'));
		for (const tag of [undefined, ...tags]) {
			const filter = button(tag ?? this.t('All', '全部'), '', () => {
				if (this.selectedGroup !== selection || selection.tag === tag) { return; }
				selection.tag = tag; this.render();
			}, 'lp-filter-btn');
			this.trackControl(filter, tag === undefined ? 'group-all' : 'group-tag:' + tag);
			filter.setAttribute('aria-pressed', String(selection.tag === tag));
			controls.append(filter);
		}
		const active = selection.tag;
		const projects = active === undefined ? group.projects : members.filter(({ tags }) => Object.values(tags).includes(active)).map(({ project }) => project);
		return { controls, projects };
	}

	private trackControl(control: HTMLElement, key: string, controls = this.contentControls): void {
		control.dataset.key = key;
		controls.set(key, control);
	}

	private actionButton(key: string): HTMLElement | undefined {
		return this.indexControls.get(key) ?? this.contentControls.get(key);
	}

	private render(activityOnly = false): void {
		if (!this.pendingSelection) { this.openingDeadline.cancel(); }
		const t = this.t, query = this.search.value.trim().toLocaleLowerCase();
		this.updatesButton.hidden = !this.storeUpdates.size && this.filter !== 'updates';
		for (const b of this.filterButtons.values()) {
			b.setAttribute('aria-pressed', String(b.dataset.id === this.filter));
			if (b.dataset.id === this.filter) {
				this.quickFilter.title = `${t('Filter projects', '筛选项目')}: ${b.dataset.label ?? b.textContent}`;
				this.quickFilter.setAttribute('aria-label', this.quickFilter.title);
			}
		}
		this.quickFilter.classList.toggle('lp-filter-active', this.filter !== 'all');
		const selected = this.selected && this.projects.get(this.selected);
		if (!activityOnly || !selected && !this.selectedGroup) { this.selectedStoreUpdate.clear(); }
		if (this.botModal.value && (!selected || selected.missing || this.botModal.value.key !== this.botProjectKey(selected))) { this.closeBotModal(); }
		if (!this.loading.hidden) {
			this.filters.hidden = false;
			this.toolbar.hidden = this.detailOpen;
			this.navigationChanged?.();
			return;
		}
		const library = [...this.projects.values()].filter(p => !p.builtin);
		const groups = this.filter === 'instances' ? [] : libraryGroups(library);
		const group = this.selectedGroup && groups.find(g => g.projects.length > 1 && g.roots.some(p => p.uri === this.selectedGroup?.uri) && (!selected || g.projects.includes(selected)));
		if (!group) { this.selectedGroup = undefined; }
		this.filters.hidden = !!group;
		const filter = this.filter;
		const category = filter === 'product' ? this.category : undefined;
		const members = category && new Set(category.projectUris);
		const inFilter = (p: LaunchpadProject) => {
			switch (filter) {
				case 'updates': return this.storeUpdates.has(p.uri);
				case 'installed': return p.distribution === 'release' || p.distribution === 'download';
				case 'source': return p.distribution === 'source';
				case 'instances': return !!p.managed;
				case 'running': return !p.missing && this.activeProjects.has(p.uri);
				case 'folder': return isPlainFolder(p);
				case 'product': return !p.missing && members?.has(p.uri) === true;
				default: return true;
			}
		};
		const matching = (p: LaunchpadProject) => {
			if (!query) { return true; }
			const variant = this.variants.get(p.uri);
			return [p.name, this.parentProject(p)?.name, p.path, projectPurpose(p, t), edition(p, t), p.published && t('Listed in Store', '商店已上架'), variant?.version ?? displayVersion(p.version), variant?.location].filter(Boolean).join(' ').toLocaleLowerCase().includes(query);
		};
		const builtins = [...this.projects.values()].filter(p => p.builtin && (filter === 'installed' || inFilter(p)) && matching(p));
		const rows = library.filter(p => inFilter(p) && matching(p));
		const active = this.element.ownerDocument.activeElement;
		const focus = isHTMLElement(active) && this.element.contains(active) ? active.dataset.key : undefined;
		const heading = (title: string, count?: number, action?: HTMLElement) => {
			const h = element('header', 'lp-shelf-head'); h.append(element('h2', '', title));
			if (count !== undefined) { h.append(element('small', '', String(count))); }
			if (action) { h.append(action); }
			return h;
		};
		this.renderIndex(groups, rows, builtins, group);
		this.toolbar.hidden = this.detailOpen;
		this.navigationChanged?.();
		const restoreFocus = () => {
			if (!focus) { return; }
			const fallback = focus.startsWith('group-tag:') ? 'group-all' : focus.replace(/^shortcut(-pin)?:/, 'index:');
			(this.actionButton(focus) ?? (fallback !== focus ? this.actionButton(fallback) : undefined))?.focus({ preventScroll: true });
		};
		this.updateIndexStatuses();
		if (activityOnly && (selected || group)) { restoreFocus(); return; }
		this.updateLabels.clear();
		this.cards.clear();
		this.contentControls.clear();
		this.updateWorkbenchLabels.length = 0;
		if (selected) {
			const headingRef = (heading: HTMLElement) => this.contentControls.set('detail:' + selected.uri, heading);
			const showDetails = (detail: HTMLElement) => {
				this.content.replaceChildren(detail);
				restoreFocus();
			};
			if (this.preview || selected.previewOnly) {
				const scopeKey = this.appearance?.key;
				this.projectUsage();
				this.runtimeDependencies = undefined;
				const open = button(t('Open project', '打开项目'), 'open-in-window', async () => {
					if (open.disabled) { return; }
					open.disabled = true; setActionLoading(open, true);
					try { await this.actions.openPreview?.(selected, scopeKey); }
					finally { open.disabled = false; setActionLoading(open, false); }
				}, 'studio-project-action lp-primary');
				this.trackControl(open, 'open:' + selected.uri);
				showDetails(projectDetails(selected, t, { headingRef, actions: [open] }));
				return;
			}
			const canRun = !!selected.distribution && !selected.missing;
			const runProject = (entryId?: string) => {
				if (this.actions.runProject) { this.actions.runProject(selected, entryId); }
				else { this.actions.project(selected, entryId); }
			};
			const showRun = canRun && selected.windowId === undefined;
			const runLabel = selected.distribution === 'source' ? t('Run project (IDE)', '运行项目（IDE）') : t('Run project (Steam)', '运行项目（Steam）');
			const primary = showRun
				? button(runLabel, 'play', () => runProject(), 'studio-project-action lp-primary')
				: button(this.actions.openLabel?.(selected) ?? openProjectLabel(selected, t), 'open-in-window', () => this.actions.project(selected), 'studio-project-action lp-primary');
			primary.disabled = !!(selected.managed && selected.missing);
			this.trackControl(primary, (showRun ? 'run:' : 'open:') + selected.uri);
			const more = button('', 'ellipsis', () => this.manage(selected, more), 'studio-project-action lp-outline lp-tool');
			this.trackControl(more, 'more:' + selected.uri);
			more.title = t('Project actions', '项目操作'); more.setAttribute('aria-label', more.title); more.setAttribute('aria-haspopup', 'menu');
			const secondaryActions = element('div', 'lp-detail-secondary');
			const bot = this.detailActionGroup(selected, 'local', t('Bot instances', 'Bot 分身'), studioBotIcon);
			const im = this.detailActionGroup(selected, 'account', t('IM integration', 'IM 集成'), 'comment-discussion');
			secondaryActions.append(bot.group, im.group);
			const entryBots = (selected.entries ?? []).filter(entry => entry.type === 'bot');
			const botEntries = entryBots.length ? entryBots : selected.projectType === 'bot' ? [undefined] : [];
			const panels = (['artifacts', 'memory', 'settings'] as const).filter(kind => this.actions.mountBotManagement && (this.actions.canMountBotManagement?.(kind, selected) ?? selected.uri.startsWith('file:')));
			const credentials = this.actions.openBotCredentials && (this.actions.canOpenBotCredentials?.(selected) ?? selected.uri.startsWith('file:'));
			const canManageBot = (panels.length || credentials) && !selected.missing && botEntries.length > 0;
			const label = projectBotManagementLabel(t);
			const management = canManageBot && selected.managed ? this.detailActionGroup(selected, 'local', label, 'settings-gear', true) : undefined;
			if (canManageBot) {
				const { group, controls } = management ?? projectDetailActionGroup(document, label);
				for (const entry of botEntries) {
					const add = (kind: ProjectBotAction) => {
						const [title, icon] = projectBotAction(kind, t);
						const label = botEntries.length > 1 ? `${title} · ${entry?.name ?? entry?.entryId}` : title;
						const open = button(label, icon, () => {
							this.openBotModal(kind, selected, entry?.entryId, label, open);
						}, 'studio-project-action lp-outline');
						this.trackControl(open, `bot-${kind}:${selected.uri}:${entry?.entryId ?? ''}`);
						open.setAttribute('aria-haspopup', 'dialog');
						controls.append(open);
					};
					for (const kind of panels) { add(kind); }
					if (credentials) { add('credentials'); }
				}
				secondaryActions.append(group);
			}
			if (this.actions.openProjectSchedules && selected.distribution === 'source' && selected.kind === 'folder' && !selected.missing && !selected.builtin && !selected.managed && selected.uri.startsWith('file:')) {
				const entries = (selected.entries ?? []).filter(entry => entry.type === 'workflow');
				const workflows = entries.length ? entries : selected.projectType === 'workflow' ? [undefined] : [];
				if (workflows.length) {
					const label = t('Workflow schedules', 'Workflow 定时计划');
					const { group, controls } = projectDetailActionGroup(document, label);
					for (const entry of workflows) {
						const title = workflows.length > 1 ? `${label} · ${entry?.name ?? entry?.entryId}` : label;
						const open = button(title, 'calendar', () => this.actions.openProjectSchedules?.(selected, entry?.entryId), 'studio-project-action lp-outline');
						this.trackControl(open, `workflow-schedules:${selected.uri}:${entry?.entryId ?? ''}`);
						controls.append(open);
					}
					secondaryActions.append(group);
				}
			}
			const usage = this.projectUsage(selected);
			const entryAction = (entry: ProjectDetailsEntry) => {
				const [item, ...additional] = this.actions.workbenchActions?.(selected, entry) ?? [];
				if (!item) { return undefined; }
				const open = button('', item.glyph, () => item.open(open), 'studio-project-action lp-outline');
				const label = element('span');
				open.append(label);
				this.trackControl(open, `workbench:${selected.uri}:${entry.type}:${entry.entryId ?? ''}`);
				const updateLabel = () => {
					const text = item.label;
					if (label.textContent === text) { return; }
					label.textContent = text;
					open.setAttribute('aria-label', `${text}: ${entry.name}`);
				};
				updateLabel();
				this.updateWorkbenchLabels.push(updateLabel);
				if (!additional.length) { return open; }
				const controls = element('span', 'lp-entry-actions');
				for (const option of additional) {
					const action = button('', option.glyph, () => option.open(action), 'studio-project-action lp-outline');
					this.trackControl(action, option.id + ':' + entry.entryId);
					action.title = option.label;
					action.ariaLabel = option.label + ': ' + entry.name;
					controls.append(action);
				}
				controls.append(open);
				return controls;
			};
			// Before an entry manifest is available, the workbench can resolve the project's default entry.
			const defaultType = selected.projectType ?? (isPlainFolder(selected) ? 'folder' : undefined);
			const fallback = !selected.entries?.length && defaultType
				? { name: selected.name, type: defaultType, primary: defaultType !== 'folder' } : undefined;
			const fallbackAction = fallback && entryAction(fallback);
			const workbench = (this.actions.workbenchActions?.(selected) ?? []).map(item => {
				const remove = item.id === 'removeWorkbench';
				const action = button(remove ? '' : item.label, item.glyph, () => item.open(action), 'studio-project-action ' + (remove ? 'lp-outline lp-tool' : 'lp-primary'));
				if (remove) { action.title = action.ariaLabel = item.label; }
				this.trackControl(action, item.id + ':' + selected.uri);
				return action;
			});
			if (workbench.length) { primary.classList.replace('lp-primary', 'lp-outline'); }
			const detail = projectDetails(selected, t, { headingRef, actions: [...workbench.slice(0, 1), primary, ...workbench.slice(1), more], secondaryActions, usage: usage?.element,
				runtimeDependencies: this.projectRuntimeDependencies(selected), versionAction: this.projectStoreUpdate(selected),
				openEntry: canRun ? runProject : undefined, defaultEntry: fallbackAction ? fallback : undefined,
				entryAction: entry => entry === fallback ? fallbackAction : entryAction(entry) });
			// Before inspection, a runnable project can look like a plain folder. Even empty folders get artwork after inspection.
			const hint = isPlainFolder(selected) && selected.artwork && !selected.missing ? this.folderBotHint(selected) : undefined;
			if (hint) { primary.closest('header')?.after(hint); }
			// Local actions resolve independently of IM. Update each group only when its actions change.
			const local = this.detailActions(selected, 'local'), account = this.detailActions(selected, 'account');
			this.updateDetailActions = () => {
				bot.update(management ? [] : local?.items.filter(item => item.id !== 'create-folder-bot' || isPlainFolder(selected)));
				if (hint) { hint.hidden = !local?.items.some(item => item.id === 'create-folder-bot'); }
				management?.update(local?.items);
				im.update(account?.items);
				secondaryActions.hidden = Array.from(secondaryActions.children).every(group => group.hasAttribute('hidden'));
			};
			this.updateDetailActions();
			showDetails(detail);
			usage?.setVisible(this.visible);
			return;
		}
		this.projectUsage();
		this.runtimeDependencies = undefined;
		this.detailActionStates.clear();
		this.updateDetailActions = undefined;
		if (this.pendingSelection) {
			if (!this.content.contains(this.opening.element)) {
				this.content.replaceChildren(this.opening.update(t('Project library', '项目仓库'), t('Opening project…', '正在打开项目…'), 'library'));
			}
			return;
		}
		this.content.replaceChildren();
		const showBuiltins = builtins.length > 0;
		if (!group && !rows.length && !showBuiltins) {
			const message = !query && filter === 'updates' ? t('No project updates available.', '暂无需要更新的项目。')
				: (!query && category?.emptyLabel) || (query || this.filter !== 'all' ? t('No matching projects.', '没有匹配的项目。') : t('No projects in your library yet.', '仓库里还没有项目。'));
			const empty = element('p', 'lp-empty'); empty.append(icon('library'), message); this.content.append(empty); return;
		}
		const gallery = (title: string, group: string, projects: LaunchpadProject[], filters?: HTMLElement) => {
			const section = element('section', `lp-collection lp-${group}`), grid = element('div', 'lp-library-grid');
			for (const p of projects) {
				const item = element('article', 'lp-library-item');
				const b = button('', '', () => this.show(p.uri), 'lp-library-card'); this.trackControl(b, group + ':' + p.uri); b.title = p.path;
				if (!this.cards.has(p.uri)) { this.cards.set(p.uri, b); }
				const art = libraryArtwork(p, p.publishedCoverKey ? this.actions.publishedCover?.(p.publishedCoverKey) : p.artwork?.cover && this.actions.cover(p));
				b.append(art, this.projectCaption(p));
				if (p.published) { b.append(publishedBadge(document, t, 'icon')); }
				const more = button('', 'ellipsis', () => this.manage(p, more), 'lp-card-more'); more.title = t('Project actions', '项目操作'); more.setAttribute('aria-label', `${more.title}: ${p.name}`); more.setAttribute('aria-haspopup', 'menu');
				this.bindMenu(b, p);
				item.append(b, more); grid.append(item);
			}
			const updateAll = this.filter === 'updates' && projects.length
				? (this.updateAllButton ??= button(this.t('Update all', '全部更新'), 'cloud-download', () => void this.updateAll(), 'lp-primary')) : undefined;
			if (updateAll) { updateAll.hidden = false; updateAll.setAttribute('aria-label', this.t('Update all projects', '全部更新项目')); }
			section.append(heading(title, projects.length, updateAll));
			if (filters) { section.append(filters); }
			section.append(grid); this.content.append(section);
		};
		if (group && this.selectedGroup) {
			const { controls, projects } = this.groupFilters(group, this.selectedGroup);
			gallery(group.title, 'group', projects, controls); restoreFocus(); return;
		}
		const joined = new Set(this.filter === 'all' && !query && !this.preview
			? [...rows, ...builtins].filter(project => this.actions.inWorkbench?.(project)) : []);
		if (joined.size) { gallery(t('Workbench projects', '工作台项目'), 'recent', [...joined]); }
		const remaining = rows.filter(p => !joined.has(p));
		const builtin = builtins.filter(p => !joined.has(p));
		if (remaining.length) {
			const title = filter === 'updates' ? t('Projects with updates', '待更新项目')
				: joined.size ? t('Other projects', '其他项目') : t('All projects', '所有项目');
			gallery(category?.label ?? title, category ? 'product' : 'all', remaining);
		}
		if (builtin.length) { gallery(t('Built-in projects', '内置项目'), 'builtins', builtin); }
		restoreFocus();
	}

	refreshWorkbench(): void {
		if (!this.preview && this.loading.hidden) { this.render(); }
	}

	setVisible(visible: boolean, launchpadVisible = visible): void {
		if (this.launchpadVisible !== launchpadVisible) {
			this.launchpadVisible = launchpadVisible;
			this.refreshStoreUpdates();
		}
		if (visible && !this.visible) {
			// Membership can change in another tab while this detail view stays mounted.
			for (const updateLabel of this.updateWorkbenchLabels) { updateLabel(); }
			this.runtimeDependencies?.view.refresh();
		}
		this.visible = visible;
		this.usage?.view.setVisible(visible);
	}

	private projectStoreUpdate(project: LaunchpadProject): HTMLElement | undefined {
		const install = this.actions.installStoreUpdate;
		if (!install || !this.storeUpdateTargets.has(project.uri)) { return undefined; }
		const control = storeUpgradeControl(this.t, project.uri, async ready => {
			if (!this.visible || this.selectedStoreUpdate.value !== control) { return false; }
			const result = await install(project, ready);
			if (result === true) { this.refreshStoreUpdates(); }
			return result;
		});
		this.selectedStoreUpdate.value = control;
		control.update(this.storeUpdates.get(project.uri));
		return control.element;
	}

	private projectRuntimeDependencies(project: LaunchpadProject): HTMLElement | undefined {
		const read = this.actions.readRuntimeDependencies;
		if (!read || !hasProjectRuntimeDependencies(project)) { this.runtimeDependencies = undefined; return; }
		const key = `${this.actionScope}:${projectUsageKey(project)}`;
		if (key !== this.runtimeDependencies?.key) {
			this.runtimeDependencies = { key, view: projectRuntimeDependencyView(document, this.t, () => read(project)) };
		}
		return this.runtimeDependencies.view.element;
	}

	private projectUsage(project?: LaunchpadProject): StudioProjectUsage | undefined {
		const key = project && `${this.actionScope}:${projectUsageKey(project)}`;
		if (key !== this.usage?.key) {
			this.usage?.view.dispose();
			const bridge = this.actions.usage;
			this.usage = key && project && bridge ? { key, view: new StudioProjectUsage(project, this.t, bridge) } : undefined;
		}
		return this.usage?.view;
	}

	private botProjectKey(project: LaunchpadProject): string {
		return JSON.stringify([this.actionScope, project.uri, project.projectId, project.distribution, project.managed, project.builtin, project.projectType,
			project.entries?.filter(entry => entry.type === 'bot').map(entry => entry.entryId)]);
	}

	private openBotModal(kind: ProjectBotAction, project: LaunchpadProject, entryId: string | undefined, title: string, origin: HTMLButtonElement): void {
		if (this.hasBotModal) { return; }
		const t = this.t;
		const lifetime = new DisposableStore();
		const close = () => { if (!lifetime.isDisposed) { this.closeBotModal(); } };
		const subject = `${project.managed ? t('Bot instance', 'Bot 分身') : t('Original Bot', 'Bot 本体')} · ${project.name}`;
		const { dialog, body, dismiss, setPage } = createStudioBotDialog(title, subject, projectBotAction(kind, t)[1], kind, close, t);
		dialog.classList.add('lp-bot-modal');
		const state = element('div', 'lp-bot-modal-state'), symbol = icon('loading'), message = element('p', 'lp-bot-modal-status');
		message.setAttribute('role', 'status');
		const retry = button(t('Try again', '重试'), 'refresh', () => mount(), 'lp-bot-modal-retry');
		state.append(symbol, message, retry); body.append(state);
		const active = lifetime.add(new MutableDisposable<DisposableStore>());
		this.element.append(dialog);
		lifetime.add(addDisposableListener(dialog, 'close', close));
		this.botModal.value = { key: this.botProjectKey(project), dispose: () => {
			lifetime.dispose();
			dialog.close(); dialog.remove();
			if (this.selected === project.uri) {
				const button = origin.isConnected ? origin : origin.dataset.key ? this.actionButton(origin.dataset.key) : undefined;
				button?.focus({ preventScroll: true });
			}
		} };
		dialog.showModal(); dismiss.focus({ preventScroll: true });
		const mount = () => {
			if (lifetime.isDisposed) { return; }
			const attempt = new DisposableStore(); active.value = attempt;
			const surface = element('div', 'lp-bot-modal-frame'); surface.inert = true; body.append(surface);
			attempt.add({ dispose: () => surface.remove() });
			dialog.classList.remove('lp-bot-modal-ready'); state.hidden = false;
			if (retry.ownerDocument.activeElement === retry) { dismiss.focus({ preventScroll: true }); }
			retry.hidden = true;
			symbol.className = 'codicon codicon-loading codicon-modifier-spin'; message.textContent = t('Loading…', '正在加载…');
			const fail: LibraryBotModal['fail'] = reason => {
				if (attempt.isDisposed) { return; }
				active.clear(); dialog.classList.remove('lp-bot-modal-ready'); state.hidden = false;
				symbol.className = `codicon codicon-${reason === 'untrusted' ? 'shield' : 'warning'}`;
				message.textContent = reason === 'untrusted' ? t('The project folder is not trusted.', '项目文件夹尚未受信任。')
					: reason === 'busy' ? t('Close the other credential prompt, then try again.', '请先关闭另一个凭据窗口，再重试。')
						: reason === 'storage' ? t('Protected credential storage is unavailable. Nothing was saved.', '受保护的凭据存储不可用，未保存任何凭据。')
							: t('Could not open this panel. Check that the project folder and Bot entry are available.', '无法打开此面板。请确认项目文件夹和 Bot 入口仍然可用。');
				retry.hidden = false; dismiss.focus({ preventScroll: true });
			};
			const modal: LibraryBotModal = { surface, lifetime: attempt, title, setPage, close: () => { if (!attempt.isDisposed) { close(); } }, fail, ready: () => {
				if (!attempt.isDisposed && dialog.open) { state.hidden = true; surface.inert = false; dialog.classList.add('lp-bot-modal-ready'); }
			} };
			try {
				if (kind === 'credentials') { this.actions.openBotCredentials?.(project, entryId, modal); }
				else { this.actions.mountBotManagement?.(kind, project, entryId, modal); }
			} catch { fail(); }
		};
		mount();
	}

	override dispose(): void {
		this.projectUsage();
		this.runtimeDependencies = undefined;
		super.dispose();
	}
}
