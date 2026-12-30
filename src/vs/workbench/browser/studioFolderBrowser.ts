/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/studioFolder.css';
import { addDisposableListener, getWindow } from '../../base/browser/dom.js';
import { StandardMouseEvent } from '../../base/browser/mouseEvent.js';
import { IAction, Separator, SubmenuAction, toAction } from '../../base/common/actions.js';
import { RunOnceScheduler } from '../../base/common/async.js';
import { Disposable, DisposableStore, toDisposable } from '../../base/common/lifecycle.js';
import { isMacintosh, isNative, language } from '../../base/common/platform.js';
import { extUri, joinPath } from '../../base/common/resources.js';
import { URI } from '../../base/common/uri.js';
import { ILanguageService } from '../../editor/common/languages/language.js';
import { getIconClasses } from '../../editor/common/services/getIconClasses.js';
import { IModelService } from '../../editor/common/services/model.js';
import { IMenuService, MenuId } from '../../platform/actions/common/actions.js';
import { IClipboardService } from '../../platform/clipboard/common/clipboardService.js';
import { ICommandService } from '../../platform/commands/common/commands.js';
import { IConfigurationService } from '../../platform/configuration/common/configuration.js';
import { IContextKeyService } from '../../platform/contextkey/common/contextkey.js';
import { IContextMenuService } from '../../platform/contextview/browser/contextView.js';
import { getPathForFile } from '../../platform/dnd/browser/dnd.js';
import { ByteSize, FileKind, FileSystemProviderCapabilities, IFileService } from '../../platform/files/common/files.js';
import { IInstantiationService } from '../../platform/instantiation/common/instantiation.js';
import { IKeybindingService } from '../../platform/keybinding/common/keybinding.js';
import { ILabelService } from '../../platform/label/common/label.js';
import { INotificationService } from '../../platform/notification/common/notification.js';
import { IOpenerService } from '../../platform/opener/common/opener.js';
import { IStorageService, StorageScope, StorageTarget } from '../../platform/storage/common/storage.js';
import { IThemeService } from '../../platform/theme/common/themeService.js';
import { loadingStatus, StudioLoading } from './studioLoading.js';
import { button, element, icon, type StudioLabel } from './studioUiElements.js';
import { folderActionLabels, type FolderEdit, FolderOperations, IStudioFolderTransfer } from './studioFolderOperations.js';
import { IDecorationsService } from '../services/decorations/common/decorations.js';
import { createStudioFolderGit, type StudioFolderGit } from './studioSourceControl.js';
import { StaticResourceContextKey } from '../common/contextkeys.js';
import { OpenWithEditorPicker } from '../services/editor/browser/openWithEditorPicker.js';
import { IEditorService, SIDE_GROUP } from '../services/editor/common/editorService.js';
import { columns, FolderItem, FolderPosition, FolderPreferences, insideFolder, readFolder, SortColumn, visibleItems } from './studioFolderModel.js';

interface FolderBrowserOptions {
	labels: Record<string, string>;
	translate?: StudioLabel;
	stateKey?: string;
	openGit?(): void;
	prepareGitDiff?(): void;
	openFile?(uri: URI, view?: string, original?: URI): Promise<unknown>;
}
const initialPosition = (path = ''): FolderPosition => ({ path, scroll: 0, filter: '' });

export class FolderBrowser extends Disposable {
	private readonly labels: Record<string, string>;
	private readonly stateKey: string;
	private static nextId = 0;
	private readonly rowId = `sf-${++FolderBrowser.nextId}-item-`;
	private readonly surface = element('section', 'studio-folder');
	private readonly caption = element('strong');
	private readonly crumbs = element('nav', 'sf-crumbs');
	private readonly filter = element('input');
	private readonly header = element('div', 'sf-columns');
	private readonly viewport = element('div', 'sf-viewport show-file-icons');
	private readonly transition = new StudioLoading();
	private readonly canvas = element('div', 'sf-canvas');
	private readonly message = element('div', 'sf-message');
	private readonly status = element('footer');
	private readonly controls = new Map<string, HTMLButtonElement>();
	private readonly watcher = this._register(new DisposableStore());
	private readonly refresh = this._register(new RunOnceScheduler(() => {
		if (this.navigating) { this.refresh.schedule(); }
		else { void this.navigate(this.position, 'refresh'); }
	}, 160));
	private readonly saveLater = this._register(new RunOnceScheduler(() => this.save(), 180));
	readonly ready: Promise<void>;
	readonly git?: StudioFolderGit;
	private readonly paint = this._register(new RunOnceScheduler(() => this.render(), 0));
	private readonly date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
	private readonly back: FolderPosition[] = [];
	private readonly forward: FolderPosition[] = [];
	private readonly preferences: FolderPreferences;
	private position = initialPosition();
	private items: FolderItem[] = [];
	private visible: FolderItem[] = [];
	private revision = 0;
	private navigating = false;
	private watched: URI | undefined;
	private active = true;
	private staleWhileHidden = false;
	private decorationsStaleWhileHidden = false;
	private error = '';
	private perRow = 1;
	private readonly rows = new Map<FolderItem, HTMLElement>();
	private readonly rowDecorations = new Map<FolderItem, DisposableStore>();
	private readonly repaintDecorations = this._register(new RunOnceScheduler(() => {
		for (const [item, row] of this.rows) { this.decorate(item, row); }
	}, 80));
	private readonly selected = new Set<string>();
	private anchor?: string;
	private editing = false;
	private operations?: FolderOperations;
	private compareSource?: URI;
	private dragging?: FolderItem[];
	private pendingPaste?: URI;
	private readonly pasteFallback = this._register(new RunOnceScheduler(() => {
		const target = this.pendingPaste;
		this.pendingPaste = undefined;
		if (target) { void this.edit('paste', [], target); }
	}, 80));

	private get edits(): FolderOperations {
		return this.operations ??= this.instantiation.createInstance(FolderOperations, this.root.uri, this.labels);
	}

	constructor(parent: HTMLElement, private readonly root: { uri: URI; name: string }, private readonly options: FolderBrowserOptions,
		@IFileService private readonly files: IFileService,
		@IEditorService private readonly editors: IEditorService,
		@IStorageService private readonly storage: IStorageService,
		@IThemeService private readonly theme: IThemeService,
		@IModelService private readonly models: IModelService,
		@ILanguageService private readonly languages: ILanguageService,
		@IContextMenuService private readonly menu: IContextMenuService,
		@IClipboardService private readonly clipboard: IClipboardService,
		@ICommandService private readonly commands: ICommandService,
		@IOpenerService private readonly opener: IOpenerService,
		@ILabelService private readonly paths: ILabelService,
		@INotificationService private readonly notifications: INotificationService,
		@IInstantiationService private readonly instantiation: IInstantiationService,
		@IDecorationsService private readonly decorations: IDecorationsService,
		@IConfigurationService private readonly configuration: IConfigurationService,
	) {
		super();
		this.labels = { ...options.labels, ...folderActionLabels(options.translate ?? ((en, zh) => language.startsWith('zh') ? zh : en)) };
		this.stateKey = options.stateKey ?? 'studio.folderBrowser';
		const saved = storage.getObject<FolderPreferences & FolderPosition>(this.stateKey, StorageScope.WORKSPACE);
		this.preferences = { grid: !!saved?.grid, showDotFiles: saved?.showDotFiles !== false,
			sort: saved && columns.includes(saved.sort) ? saved.sort : 'name', descending: !!saved?.descending };
		const title = element('header');
		title.append(icon('folder-opened'), this.caption);
		if (createStudioFolderGit && (options.openGit || !options.openFile)) {
			this.git = this._register(createStudioFolderGit(root.uri, this.instantiation));
			// Launchpad owns the title bar and the visibility of parked folder views.
			if (!options.openFile) {
				const branch = element('span', 'sf-git-branch');
				const count = element('span');
				const sync = element('span');
				const git = button('', 'git-branch', () => this.openGit(), 'sf-git');
				git.append(branch, icon('diff'), count, sync);
				git.hidden = true;
				title.append(git);
				this._register(this.git.onDidChange(() => {
					const state = this.git?.status;
					git.hidden = !state;
					if (!state) { return; }
					branch.textContent = state.branch;
					count.textContent = String(state.changed);
					sync.hidden = state.behind === undefined;
					sync.textContent = sync.hidden ? '' : `↓${state.behind} ↑${state.ahead}`;
					git.ariaLabel = git.title = [this.labels.openGit, state.branch, this.labels.gitCount.replace('{0}', String(state.changed)), sync.textContent].filter(Boolean).join(' · ');
				}));
				this.git.setVisible(true);
			}
		}
		const toolbar = element('div', 'sf-toolbar');
		const control = (id: string, glyph: string, action: () => void) => {
			const node = button('', glyph, action, `sf-${id}`);
			node.title = this.labels[id]; node.setAttribute('aria-label', node.title);
			this.controls.set(id, node);
			return node;
		};
		const search = element('label', 'sf-search');
		this.filter.type = 'search'; this.filter.placeholder = this.labels.filter;
		this.filter.setAttribute('aria-label', this.labels.filter);
		search.append(icon('search'), this.filter);
		const views = element('div', 'sf-views');
		views.append(control('list', 'list-flat', () => this.switchView(false)), control('grid', 'table', () => this.switchView(true)));
		const menuButton = control('folderOptions', 'ellipsis', () => this.optionsMenu());
		menuButton.setAttribute('aria-haspopup', 'menu');
		toolbar.append(control('back', 'chevron-left', () => this.history('back')), control('forward', 'chevron-right', () => this.history('forward')),
			control('up', 'arrow-up', () => this.up()), this.crumbs, control('refresh', 'refresh', () => this.refreshFolder()),
			search, control('showDotFiles', 'eye', () => this.toggleDotFiles()),
			control('sort', 'sort-precedence', () => this.menu.showContextMenu({ getAnchor: () => this.controls.get('sort')!, getActions: () => this.sortActions() })), views, menuButton);
		for (const id of columns) {
			const column = button(this.labels[id], '', () => this.sort(id), `sf-${id}`);
			column.append(icon('chevron-up')); this.header.append(column);
		}
		this.viewport.tabIndex = 0;
		this.viewport.setAttribute('aria-multiselectable', 'true');
		this.viewport.setAttribute('role', 'listbox'); this.viewport.setAttribute('aria-label', root.name);
		this.viewport.append(this.canvas, this.message);
		this.status.setAttribute('role', 'status');
		if (!options.openFile) { this.surface.append(title); }
		const body = element('div', 'sf-body');
		this.transition.element.hidden = true;
		body.append(this.viewport, this.transition.element);
		this.surface.append(toolbar, this.header, body, this.status);
		parent.append(this.surface);
		this._register(toDisposable(() => { ++this.revision; this.save(); this.clearRows(); this.surface.remove(); }));
		this._register(this.decorations.onDidChangeDecorations(event => {
			if (!this.active) { this.decorationsStaleWhileHidden = true; return; }
			for (const item of this.rows.keys()) {
				if (event.affectsResource(item.resource)) { this.repaintDecorations.schedule(); break; }
			}
		}));
		this._register(this.configuration.onDidChangeConfiguration(event => {
			if (event.affectsConfiguration('explorer.decorations')) {
				if (!this.active) { this.decorationsStaleWhileHidden = true; }
				else { this.repaintDecorations.schedule(); }
			}
		}));
		this._register(storage.onWillSaveState(() => this.save()));
		this._register(theme.onDidFileIconThemeChange(() => { this.clearRows(); this.render(); }));
		this._register(addDisposableListener(this.filter, 'input', () => { this.position.filter = this.filter.value; this.update(0); }));
		this._register(addDisposableListener(this.viewport, 'scroll', () => { this.paint.schedule(); this.saveLater.schedule(); }));
		this._register(addDisposableListener(this.viewport, 'keydown', event => this.keydown(event)));
		this._register(addDisposableListener(this.viewport, 'blur', () => this.cancelPaste()));
		this._register(addDisposableListener(this.viewport, 'paste', event => {
			event.preventDefault();
			event.stopPropagation();
			const directory = this.pendingPaste ?? this.pasteDirectory();
			this.cancelPaste();
			if (event.clipboardData?.files.length) { void this.importFiles(event.clipboardData.files, directory); }
			else { void this.edit('paste', [], directory); }
		}));
		this.registerDragAndDrop();
		this._register(addDisposableListener(this.viewport, 'click', event => {
			const item = this.at(event);
			this.select(item, event.shiftKey, isMacintosh ? event.metaKey : event.ctrlKey);
			this.viewport.focus({ preventScroll: true });
		}));
		this._register(addDisposableListener(this.viewport, 'dblclick', event => { const item = this.at(event); if (item) { void this.open(item); } }));
		this._register(addDisposableListener(this.viewport, 'contextmenu', event => {
			event.preventDefault(); event.stopPropagation();
			const item = this.at(event);
			if (!item || !this.selected.has(item.name)) { this.select(item); }
			this.focus();
			this.itemMenu(item, event);
		}));
		this.navigation();
		const start = initialPosition(typeof saved?.path === 'string' ? saved.path : '');
		start.selected = saved?.selected; start.scroll = saved?.scroll ?? 0;
		this.ready = this.navigate(start, 'restore');
	}

	focus(): void { this.viewport.focus({ preventScroll: true }); }

	setVisible(visible: boolean): void {
		if (this.active === visible) { return; }
		this.active = visible;
		if (!visible) {
			this.refresh.cancel();
			this.repaintDecorations.cancel();
			this.watcher.clear();
			this.watched = undefined;
			return;
		}
		this.watch(this.directory, false);
		if (this.staleWhileHidden) {
			this.staleWhileHidden = false;
			this.refresh.schedule(0);
		}
		if (this.decorationsStaleWhileHidden) {
			this.decorationsStaleWhileHidden = false;
			this.repaintDecorations.schedule(0);
		}
	}

	layout(): void {
		this.crumbs.scrollLeft = this.crumbs.scrollWidth;
		this.render();
	}

	private refreshFolder(): void {
		this.refresh.schedule(0);
		this.git?.refresh();
	}

	private openGit(): void {
		if (!this.git?.status || this._store.isDisposed || this.surface.closest('[inert]')) { return; }
		if (this.options.openGit) { this.options.openGit(); }
		else { void this.commands.executeCommand('studio.internalOpenSteamTool', 'git').then(undefined, error => this.notifications.error(error)); }
	}

	private save(): void {
		this.storage.store(this.stateKey, { ...this.preferences, path: this.position.path, selected: this.position.selected, scroll: this.viewport.scrollTop }, StorageScope.WORKSPACE, StorageTarget.MACHINE);
	}

	private navigation(): void {
		this.controls.get('back')!.disabled = !this.back.length;
		this.controls.get('forward')!.disabled = !this.forward.length;
		this.controls.get('up')!.disabled = !this.position.path;
		this.crumbs.replaceChildren();
		const names = [this.root.name, ...this.position.path.split('/').filter(Boolean)];
		this.caption.textContent = names.at(-1)!;
		for (const [index, name] of names.entries()) {
			const path = names.slice(1, index + 1).join('/');
			const crumb = button(name, '', () => { if (path !== this.position.path) { void this.navigate(initialPosition(path)); } });
			crumb.title = name;
			if (index) { this.crumbs.append(icon('chevron-right')); }
			this.crumbs.append(crumb);
		}
		this.crumbs.scrollLeft = this.crumbs.scrollWidth;
	}

	private up(): void {
		if (!this.position.path) { return; }
		const segments = this.position.path.split('/');
		const selected = segments.pop();
		void this.navigate({ ...initialPosition(segments.join('/')), selected });
	}

	private history(direction: 'back' | 'forward'): void {
		const target = this[direction].at(-1);
		if (target) { void this.navigate(target, direction); }
	}

	private async navigate(next: FolderPosition, action: 'open' | 'back' | 'forward' | 'refresh' | 'restore' = 'open'): Promise<void> {
		if (action !== 'refresh') { this.cancelPaste(); }
		const revision = ++this.revision;
		this.refresh.cancel();
		this.navigating = true;
		this.viewport.setAttribute('aria-busy', 'true');
		const refreshing = action === 'refresh' && this.items.length > 0;
		if (!refreshing) {
			this.transition.update(next.path.split('/').pop() || this.root.name, this.labels.loading, 'folder-opened');
		}
		this.transition.element.hidden = refreshing;
		this.viewport.inert = !refreshing;
		this.status.replaceChildren(...(refreshing ? [loadingStatus(this.labels.loading)] : []));
		try {
			const directory = next.path ? joinPath(this.root.uri, next.path) : this.root.uri;
			if (!await insideFolder(this.files, this.root.uri, directory)) { throw new Error(this.labels.outsideFolder); }
			if (revision !== this.revision) { return; }
			const items = await readFolder(this.files, directory, this.labels);
			if (revision !== this.revision) { return; }
			this.error = '';
			this.position.scroll = this.viewport.scrollTop;
			if (action === 'back') { this.forward.push(this.position); this.back.pop(); }
			if (action === 'forward') { this.back.push(this.position); this.forward.pop(); }
			if (action === 'open') { this.back.push(this.position); this.forward.length = 0; }
			this.pending.clear();
			if (action === 'refresh') {
				const previous = new Map(this.items.map(item => [item.name, item]));
				this.items = items.map(item => {
					const existing = previous.get(item.name);
					if (!existing || existing.directory !== item.directory || existing.link !== item.link) { return item; }
					this.requested.delete(existing);
					return existing;
				});
			} else {
				this.position = next;
				this.selected.clear();
				this.anchor = next.selected;
				if (next.selected) { this.selected.add(next.selected); }
				this.filter.value = next.filter;
				this.items = items;
				this.navigation();
			}
			this.watch(directory);
			this.update(next.scroll);
			if (action === 'open' && next.selected) { this.revealSelection(); }
		} catch (error) {
			if (revision !== this.revision) { return; }
			if (action === 'restore' && next.path) { return this.navigate(initialPosition(), 'restore'); }
			if (action === 'refresh' && next.path && !await this.files.exists(joinPath(this.root.uri, next.path))) {
				if (revision === this.revision) { return this.navigate(initialPosition(), 'restore'); }
				return;
			}
			if (revision !== this.revision) { return; }
			this.error = `${this.labels.readError} ${error instanceof Error ? error.message : String(error)}`;
			this.update(this.viewport.scrollTop);
		} finally {
			if (revision === this.revision) {
				this.navigating = false;
				this.viewport.setAttribute('aria-busy', 'false');
				this.viewport.inert = false;
				this.transition.element.hidden = true;
				if (action !== 'refresh' && action !== 'restore' && !this.surface.closest('[inert]')) { this.focus(); }
			}
		}
	}

	private watch(directory: URI, scheduleFollowUp = true): void {
		if (!this.active) {
			this.staleWhileHidden = true;
			return;
		}
		if (extUri.isEqual(this.watched, directory)) { return; }
		this.watched = directory;
		this.watcher.clear();
		const watcher = this.watcher.add(this.files.createWatcher(directory, { recursive: false, excludes: [] }));
		const changed = () => {
			if (!this.active) { this.staleWhileHidden = true; return; }
			this.refresh.schedule();
		};
		this.watcher.add(watcher.onDidChange(changed));
		this.watcher.add(this.files.onDidFilesChange(change => {
			const child = (uri: URI) => extUri.isEqual(extUri.dirname(uri), directory);
			if (change.contains(directory) || change.rawAdded.some(child) || change.rawUpdated.some(child) || change.rawDeleted.some(child)) { changed(); }
		}));
		// A provider may install the non-recursive watch asynchronously, after the first listing.
		if (scheduleFollowUp) { this.refresh.schedule(350); }
	}

	private async open(item: FolderItem, mode: 'open' | 'external' | 'side' | 'with' = 'open', original?: URI): Promise<void> {
		if (item.directory) {
			await this.navigate(initialPosition(extUri.relativePath(this.root.uri, item.resource)!));
			return;
		}
		try {
			if (!await insideFolder(this.files, this.root.uri, item.resource) || original && !await insideFolder(this.files, this.root.uri, original)) {
				throw new Error(this.labels.outsideFolder);
			}
			const options = mode === 'with' ? await this.instantiation.createInstance(OpenWithEditorPicker).pick({ resource: item.resource }) : {};
			if (!options) { return; }
			if (this._store.isDisposed || this.surface.closest('[inert]') || !this.items.includes(item)) { return; }
			if (mode === 'external') { await this.opener.open(item.resource, { openExternal: true, fromUserGesture: true }); }
			else if (this.options.openFile) { await this.options.openFile(item.resource, typeof options.override === 'string' ? options.override : undefined, original); }
			else if (original) { await this.editors.openEditor({ original: { resource: original }, modified: { resource: item.resource }, options: { pinned: true } }); }
			else { await this.editors.openEditor({ resource: item.resource, options: { ...options, pinned: true } }, mode === 'side' ? SIDE_GROUP : undefined); }
		} catch (error) { this.notifications.error(error); this.refresh.schedule(); }
	}

	private get directory(): URI { return this.position.path ? joinPath(this.root.uri, this.position.path) : this.root.uri; }

	private selection(): FolderItem[] { return this.visible.filter(item => this.selected.has(item.name)); }

	private pasteDirectory(): URI {
		const [item] = this.selection();
		return this.selected.size === 1 && item?.directory ? item.resource : this.directory;
	}

	private cancelPaste(): void {
		this.pasteFallback.cancel();
		this.pendingPaste = undefined;
	}

	private async importFiles(files: FileList, directory: URI): Promise<void> {
		const entries = Array.from(files);
		const paths = entries.map(file => getPathForFile(file));
		if (directory.scheme === 'file' && paths.every((path): path is string => !!path)) {
			return this.edit('paste', [], directory, paths.map(path => URI.file(path)));
		}
		try {
			// A browser clears the original DataTransfer as soon as the drop/paste event returns.
			const transfer = new DataTransfer();
			for (const file of entries) { transfer.items.add(file); }
			if (!await insideFolder(this.files, this.root.uri, directory)) { throw new Error(this.labels.outsideFolder); }
			if (this._store.isDisposed || this.surface.closest('[inert]')) { return; }
			await this.instantiation.invokeFunction(accessor => accessor.get(IStudioFolderTransfer).upload(directory, transfer.files));
			this.refresh.schedule(0);
		} catch (error) { this.notifications.error(error); }
	}

	private registerDragAndDrop(): void {
		const clear = () => this.viewport.querySelector('.sf-drop')?.classList.remove('sf-drop');
		const copy = (event: DragEvent) => !this.dragging || (isMacintosh ? event.altKey : event.ctrlKey);
		this._register(addDisposableListener(this.viewport, 'dragstart', event => {
			const item = this.at(event);
			if (!item || !event.dataTransfer) { return; }
			if (!this.selected.has(item.name)) { this.select(item); }
			this.dragging = this.selection();
			event.dataTransfer.effectAllowed = 'copyMove';
			event.dataTransfer.setData('text/uri-list', this.dragging.map(entry => entry.resource.toString()).join('\r\n'));
		}));
		this._register(addDisposableListener(this.viewport, 'dragover', event => {
			if (!event.dataTransfer || !this.dragging && !event.dataTransfer.types.includes('Files')) { return; }
			event.preventDefault(); event.stopPropagation();
			clear();
			const item = this.at(event);
			if (item?.directory) { this.rows.get(item)?.classList.add('sf-drop'); }
			event.dataTransfer.dropEffect = copy(event) ? 'copy' : 'move';
		}));
		this._register(addDisposableListener(this.viewport, 'dragleave', clear));
		this._register(addDisposableListener(this.viewport, 'dragend', () => { this.dragging = undefined; clear(); }));
		this._register(addDisposableListener(this.viewport, 'drop', event => {
			if (!this.dragging && !event.dataTransfer?.files.length) { return; }
			event.preventDefault(); event.stopPropagation();
			clear();
			const item = this.at(event);
			const directory = item?.directory ? item.resource : this.directory;
			if (this.dragging) {
				const entries = this.dragging;
				const action = copy(event) ? 'duplicate' : 'move';
				this.dragging = undefined;
				if (!item?.directory && action === 'move' || item && entries.includes(item)) { return; }
				void this.edit(action, entries, directory);
			} else if (event.dataTransfer) { void this.importFiles(event.dataTransfer.files, directory); }
		}));
	}

	private async edit(action: FolderEdit, items = this.selection(), directory = this.directory, external?: URI[]): Promise<void> {
		if (this.editing) { return; }
		const position = this.position;
		const current = () => !this._store.isDisposed && !this.surface.closest('[inert]') && position === this.position;
		if (!current()) { return; }
		this.editing = true;
		try {
			const targets = await this.edits.run(action, directory, items, current, external);
			if (!current()) { return; }
			if (targets) {
				const names = targets.filter(uri => extUri.isEqual(extUri.dirname(uri), this.directory)).map(uri => extUri.basename(uri));
				this.selected.clear();
				for (const name of names) { this.selected.add(name); }
				this.position.selected = this.anchor = names[0];
				if (names.length) { this.position.filter = this.filter.value = ''; }
				await this.navigate(this.position, 'refresh');
				if (current() && names.length) { this.revealSelection(); }
			}
		} catch (error) {
			this.notifications.error(error);
			if (current()) { this.refresh.schedule(); }
		} finally {
			this.editing = false;
			if (current()) { this.render(); this.focus(); }
		}
	}

	private async copyPaths(items: FolderItem[], relative = false): Promise<void> {
		if (!items.length) { return; }
		this.operations?.cancelCut();
		await this.clipboard.writeText(items.map(item => relative ? extUri.relativePath(this.root.uri, item.resource) : this.paths.getUriLabel(item.resource)).join('\n'));
		this.render();
	}

	private fileActions(item?: FolderItem) {
		const position = this.position;
		const items = item ? this.selection() : [];
		const directory = item?.directory && items.length === 1 ? item.resource : this.directory;
		const writable = !this.files.hasCapability(directory, FileSystemProviderCapabilities.Readonly);
		const action = (id: string, run: () => unknown, enabled = true) => toAction({
			id: `studio.folder.${id}`, label: this.labels[id], enabled,
			run: async () => {
				if (position === this.position && !this._store.isDisposed && !this.surface.closest('[inert]') && items.every(value => this.items.includes(value))) {
					await run();
				}
			},
		});
		const edit = (id: FolderEdit, target = this.directory) => action(id, async () => {
			if (id === 'paste' && isNative && !await this.clipboard.hasResources()) {
				this.focus();
				await this.clipboard.triggerPaste(getWindow(this.surface).vscodeWindowId);
				return;
			}
			return this.edit(id, id === 'paste' ? [] : items, target);
		}, !this.editing && (writable || id === 'copy'));
		const local = isNative && directory.scheme === 'file' && !directory.authority;
		const create = [edit('newFile', directory), edit('newFolder', directory)];
		const paths = [action('copyPath', () => items.length ? this.copyPaths(items) : this.clipboard.writeText(this.paths.getUriLabel(directory))),
			...(item ? [action('copyRelativePath', () => this.copyPaths(items, true))] : []),
			...(local && items.length <= 1 ? [action('reveal', () => this.commands.executeCommand('revealFileInOS', item?.resource ?? directory))] : [])];
		if (!item) {
			const undo = [...(this.operations?.canUndo ? [edit('undo')] : []), ...(this.operations?.canRedo ? [edit('redo')] : [])];
			return [...create, new Separator(), edit('paste'), ...undo, new Separator(),
				action('selectAll', () => this.selectAll(), !!this.visible.length), action('refresh', () => this.refreshFolder()), new Separator(), ...paths];
		}
		const opening: IAction[] = [];
		if (items.length === 1 || items.every(entry => !entry.directory)) {
			opening.push(action('open', async () => { for (const entry of items) { await this.open(entry); } }));
			if (!item.directory) {
				opening.push(action('openToSide', async () => { for (const entry of items) { await this.open(entry, 'side'); } }));
				if (items.length === 1) {
					if (this.git?.hasChange(item.resource)) {
						opening.push(action('openGitChanges', async () => {
							try {
								if (!await insideFolder(this.files, this.root.uri, item.resource)) { throw new Error(this.labels.outsideFolder); }
								if (this._store.isDisposed || this.surface.closest('[inert]') || position !== this.position || !this.git?.hasChange(item.resource)) { return; }
								this.options.prepareGitDiff?.();
								await this.git.openChange(item.resource);
							} catch (error) { this.notifications.error(error); }
						}));
					}
					opening.push(action('openWith', () => this.open(item, 'with')));
					if (local) { opening.push(action('openExternal', () => this.open(item, 'external'))); }
					if (this.compareSource && !extUri.isEqual(item.resource, this.compareSource)) {
						opening.push(action('compare', () => this.open(item, 'open', this.compareSource)));
					}
					opening.push(action('selectForCompare', () => { this.compareSource = item.resource; }));
				} else if (items.length === 2) {
					opening.push(action('compareSelected', () => this.open(items[1], 'open', items[0].resource)));
				}
			} else { opening.push(...create); }
			opening.push(new Separator());
		}
		return [
			...opening,
			edit('cut'), edit('copy'), edit('paste', directory), edit('duplicate'), new Separator(), ...paths,
			new Separator(), ...(items.length === 1 ? [edit('rename')] : []), edit('delete'),
		];
	}

	// Explorer's built-in edits read the tree selection. Handle those locally and
	// pass the real resource and multi-selection to the remaining contributed actions.
	private explorerActions(item?: FolderItem): IAction[] {
		const uri = item?.resource ?? this.directory;
		const selection = item ? this.selection().map(entry => entry.resource) : [uri];
		const handled = new Set(['explorer.newFile', 'explorer.newFolder', 'explorer.openToSide', 'explorer.openWith',
			'selectForCompare', 'compareFiles', 'compareSelected', 'filesExplorer.cut', 'filesExplorer.copy', 'filesExplorer.paste',
			'copyFilePath', 'copyRelativeFilePath', 'renameFile', 'deleteFile', 'moveFileToTrash', 'revealFileInOS']);
		return this.instantiation.invokeFunction(accessor => {
			const scoped = accessor.get(IContextKeyService).createScoped(this.viewport);
			try {
				new StaticResourceContextKey(scoped, this.files, this.languages, this.models).set(uri);
				const readOnly = this.files.hasCapability(uri, FileSystemProviderCapabilities.Readonly);
				const context = scoped.createOverlay([
					['explorerResourceIsFolder', item?.directory ?? true], ['explorerResourceIsRoot', extUri.isEqual(uri, this.root.uri)],
					['explorerResourceReadonly', readOnly], ['explorerResourceParentReadonly', readOnly],
					['explorerResourceCut', !!this.operations?.isCut(uri)], ['filesExplorerFocus', true], ['explorerViewletFocus', true],
					['listDoubleSelection', selection.length === 2], ['listMultiSelection', selection.length > 1],
				]);
				const groups = accessor.get(IMenuService).getMenuActions(MenuId.ExplorerContext, context, { args: [uri, selection] });
				const actions: IAction[] = [];
				const position = this.position;
				for (const [group, entries] of groups) {
					if (group === '2_workspace') { continue; }
					const extra = entries.filter(action => !handled.has(action.id)).map(action => {
						if (action instanceof SubmenuAction) { return action; }
						const id = action.id;
						const label = this.labels[id] || action.label;
						return toAction({ id, label, enabled: action.enabled, checked: action.checked, run: async () => {
							for (const resource of selection) {
								if (!await insideFolder(this.files, this.root.uri, resource)) { throw new Error(this.labels.outsideFolder); }
							}
							if (position !== this.position || this._store.isDisposed || this.surface.closest('[inert]')) { return; }
							if (id === 'explorer.download' || id === 'explorer.upload') {
								const service = this.instantiation.invokeFunction(a => a.get(IStudioFolderTransfer));
								return id === 'explorer.download' ? service.download(selection) : service.upload(uri);
							}
							return action.run();
						} });
					});
					if (extra.length) { actions.push(new Separator(), ...extra); }
				}
				return actions;
			} finally { scoped.dispose(); }
		});
	}

	private itemMenu(item?: FolderItem, event?: MouseEvent): void {
		const own = this.fileActions(item);
		const compare = own.some(action => action.id === 'studio.folder.openGitChanges');
		const actions = [...own, ...this.explorerActions(item).filter(action => !compare || action.id !== 'git.openChange')];
		const keybindings = this.instantiation.invokeFunction(accessor => accessor.get(IKeybindingService));
		const mod = isMacintosh ? 'cmd' : 'ctrl';
		const keys: Record<string, string> = {
			open: 'enter', openToSide: mod + '+enter', newFile: mod + '+n', newFolder: mod + '+shift+n',
			copy: mod + '+c', cut: mod + '+x', paste: mod + '+v', duplicate: mod + '+d', selectAll: mod + '+a',
			copyPath: mod + '+shift+c', rename: 'f2', delete: isMacintosh ? 'cmd+backspace' : 'delete',
			refresh: 'f5', undo: mod + '+z', redo: isMacintosh ? 'cmd+shift+z' : 'ctrl+y',
		};
		this.menu.showContextMenu({
			getAnchor: () => event ? new StandardMouseEvent(getWindow(this.surface), event) : (item && this.rows.get(item)) || this.viewport,
			getActions: () => actions,
			getKeyBinding: action => {
				const key = action.id.startsWith('studio.folder.') && keys[action.id.slice('studio.folder.'.length)];
				return key ? keybindings.resolveUserBinding(key)[0] : keybindings.lookupKeybinding(action.id);
			},
		});
	}

	private toggleDotFiles(): void {
		this.preferences.showDotFiles = !this.preferences.showDotFiles;
		this.update(0);
	}

	private optionsMenu(): void {
		this.menu.showContextMenu({ getAnchor: () => this.controls.get('folderOptions')!, getActions: () => [
			...this.fileActions(), new Separator(),
			...(this.git?.status ? [toAction({ id: 'studio.folder.openGit', label: this.labels.openGit, run: () => this.openGit() }), new Separator()] : []),
			toAction({ id: 'studio.folder.list', label: this.labels.list, checked: !this.preferences.grid, run: () => this.switchView(false) }),
			toAction({ id: 'studio.folder.grid', label: this.labels.grid, checked: this.preferences.grid, run: () => this.switchView(true) }),
			new Separator(),
			new SubmenuAction('studio.folder.sort', this.labels.sort, this.sortActions()),
			toAction({ id: 'studio.folder.showDotFiles', label: this.labels.showDotFiles, checked: this.preferences.showDotFiles, run: () => this.toggleDotFiles() }),
		] });
	}

	private sortActions() {
		return columns.map(id => toAction({ id: `studio.folder.sort.${id}`, label: this.labels[id],
			checked: this.preferences.sort === id, run: () => this.sort(id) }));
	}

	private sort(id: SortColumn): void {
		this.preferences.descending = this.preferences.sort === id && !this.preferences.descending;
		this.preferences.sort = id; this.update(0);
	}

	private switchView(grid: boolean): void {
		if (this.preferences.grid === grid) { return; }
		const first = Math.floor(this.viewport.scrollTop / this.rowHeight) * this.perRow;
		this.preferences.grid = grid;
		this.update(0);
		this.viewport.scrollTop = Math.floor(first / this.perRow) * this.rowHeight;
		this.revealSelection(); this.focus();
	}

	private at(event: MouseEvent): FolderItem | undefined {
		const index = (event.target as HTMLElement).closest<HTMLElement>('.sf-item')?.dataset.index;
		return index === undefined ? undefined : this.visible[Number(index)];
	}

	private select(item: FolderItem | undefined, extend = false, toggle = false): void {
		const anchor = extend ? this.visible.findIndex(row => row.name === this.anchor) : -1;
		if (!toggle || !item) { this.selected.clear(); }
		if (item && anchor >= 0) {
			const end = this.visible.indexOf(item);
			for (let i = Math.min(anchor, end); i <= Math.max(anchor, end); i++) { this.selected.add(this.visible[i].name); }
		} else {
			this.anchor = item?.name;
			if (item && !(toggle && this.selected.delete(item.name))) { this.selected.add(item.name); }
		}
		this.position.selected = item && this.selected.has(item.name) ? item.name : this.selected.values().next().value;
		this.updateStatus(); this.render(); this.saveLater.schedule();
	}

	private selectAll(): void {
		for (const item of this.visible) { this.selected.add(item.name); }
		this.position.selected ??= this.visible[0]?.name;
		this.anchor = this.position.selected;
		this.updateStatus(); this.render(); this.focus();
	}

	private revealSelection(): void {
		const index = this.visible.findIndex(item => item.name === this.position.selected);
		if (index < 0) { return; }
		const top = Math.floor(index / this.perRow) * this.rowHeight;
		this.viewport.scrollTop = Math.min(top, Math.max(this.viewport.scrollTop, top + this.rowHeight - this.viewport.clientHeight));
		this.render();
	}

	private keydown(event: KeyboardEvent): void {
		if (event.isComposing || event.defaultPrevented || event.target !== this.viewport) { return; }
		const key = event.key;
		const primary = isMacintosh ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
		const plain = !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
		const navOnly = !event.ctrlKey && !event.metaKey && !event.altKey;
		const altOnly = event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
		const primaryOnly = primary && !event.altKey && !event.shiftKey;
		const index = this.visible.findIndex(item => item.name === this.position.selected);
		const shortcut = primary && !event.altKey ? key.toLowerCase() : '';
		if (shortcut === 'a' && !event.shiftKey) { this.selectAll(); }
		else if (shortcut === 'c' && event.shiftKey) { void this.copyPaths(this.selection()); }
		else if (shortcut === 'c') { void this.edit('copy'); }
		else if (shortcut === 'x' && !event.shiftKey) { void this.edit('cut'); }
		else if (shortcut === 'v' && !event.shiftKey) {
			// Let the platform deliver real files. Some web hosts only expose the resource clipboard.
			event.stopPropagation();
			this.pendingPaste = this.pasteDirectory();
			this.pasteFallback.schedule();
			return;
		}
		else if (shortcut === 'd' && !event.shiftKey) { void this.edit('duplicate'); }
		else if (shortcut === 'z') { void this.edit(event.shiftKey ? 'redo' : 'undo'); }
		else if (shortcut === 'y' && !isMacintosh && !event.shiftKey) { void this.edit('redo'); }
		else if (shortcut === 'n') { void this.edit(event.shiftKey ? 'newFolder' : 'newFile'); }
		else if (shortcut === 'f' && !event.shiftKey) { this.filter.focus(); this.filter.select(); }
		else if (plain && key === 'F2' && this.selected.size === 1) { void this.edit('rename'); }
		else if (plain && key === 'Delete' || isMacintosh && primaryOnly && key === 'Backspace') { if (!event.repeat) { void this.edit('delete'); } }
		else if (plain && key === 'Escape') { this.cancelPaste(); this.operations?.cancelCut(); this.select(undefined); }
		else if (plain && key === 'F5') { this.refreshFolder(); }
		else if (altOnly && key === 'ArrowLeft' || isMacintosh && primaryOnly && key === '[') { this.history('back'); }
		else if (altOnly && key === 'ArrowRight' || isMacintosh && primaryOnly && key === ']') { this.history('forward'); }
		else if ((altOnly || isMacintosh && primaryOnly) && key === 'ArrowUp' || plain && key === 'Backspace') { this.up(); }
		else if (((plain || primaryOnly) && key === 'Enter' || isMacintosh && primaryOnly && key === 'ArrowDown') && index >= 0) { void this.open(this.visible[index], primary && key === 'Enter' ? 'side' : 'open'); }
		else if (plain && key === 'ContextMenu' || navOnly && event.shiftKey && key === 'F10') { this.itemMenu(this.visible[index]); }
		else if (navOnly && ['Home', 'End', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown'].includes(key)) {
			const page = Math.max(1, Math.floor(this.viewport.clientHeight / this.rowHeight)) * this.perRow;
			const delta = key === 'PageUp' ? -page : key === 'PageDown' ? page : key === 'ArrowDown' ? this.perRow : key === 'ArrowUp' ? -this.perRow : key === 'ArrowRight' ? 1 : -1;
			const next = key === 'End' ? this.visible.length - 1 : key === 'Home' || index < 0 ? 0 : index + delta;
			this.select(this.visible[Math.max(0, Math.min(next, this.visible.length - 1))], event.shiftKey); this.revealSelection();
		} else { return; }
		event.preventDefault(); event.stopPropagation();
	}

	private get rowHeight(): number { return this.preferences.grid ? 108 : 32; }

	private update(scroll: number): void {
		const { grid, showDotFiles, sort, descending } = this.preferences;
		this.surface.classList.toggle('sf-icons', grid);
		this.controls.get('grid')!.setAttribute('aria-pressed', String(grid));
		this.controls.get('list')!.setAttribute('aria-pressed', String(!grid));
		this.controls.get('showDotFiles')!.setAttribute('aria-pressed', String(showDotFiles));
		for (const [i, id] of columns.entries()) {
			this.header.children[i].setAttribute('aria-sort', sort !== id ? 'none' : descending ? 'descending' : 'ascending');
		}
		this.visible = visibleItems(this.items, this.position.filter, this.preferences);
		const visible = new Set(this.visible.map(item => item.name));
		for (const name of this.selected) { if (!visible.has(name)) { this.selected.delete(name); } }
		if (!this.position.selected || !this.selected.has(this.position.selected)) { this.position.selected = this.selected.values().next().value; }
		if (!this.anchor || !visible.has(this.anchor)) { this.anchor = this.position.selected; }
		const count = this.visible.length;
		this.message.hidden = count > 0;
		this.message.textContent = this.error || (this.items.length ? this.labels.noMatches : this.labels.emptyFolder);
		this.updateStatus();
		this.render(scroll); this.saveLater.schedule();
		if (sort === 'size' || sort === 'modified') { this.loadMetadata(this.visible); }
	}

	private updateStatus(): void {
		const count = this.visible.length;
		const total = count === 1 ? this.labels.oneItem : this.labels.itemCount.replace('{0}', String(count));
		this.status.textContent = this.error || (this.selected.size > 1 ? total + ' · ' + this.labels.selectedCount.replace('{0}', String(this.selected.size)) : total);
		this.status.title = this.status.textContent;
		this.status.classList.toggle('sf-error', !!this.error);
	}

	private clearRows(): void {
		for (const entry of this.rowDecorations.values()) { entry.dispose(); }
		this.rowDecorations.clear();
		this.rows.clear();
		this.canvas.replaceChildren();
	}

	/** Use the same file decoration providers, colors and directory bubbles as Explorer. */
	private decorate(item: FolderItem, row: HTMLElement): void {
		const colors = this.configuration.getValue<boolean>('explorer.decorations.colors') !== false;
		const badges = this.configuration.getValue<boolean>('explorer.decorations.badges') !== false;
		const decoration = colors || badges ? this.decorations.getDecoration(item.resource, item.directory) : undefined;
		this.rowDecorations.get(item)?.dispose();
		this.rowDecorations.delete(item);
		if (!decoration) { return; }

		const store = new DisposableStore();
		this.rowDecorations.set(item, store);
		store.add(decoration);
		const name = row.children[0];
		const label = name.children[1];
		if (colors) { label.classList.add(decoration.labelClassName); }
		label.classList.toggle('sf-strike', decoration.strikethrough);
		const badge = badges ? element('span', 'sf-decoration') : undefined;
		if (badge) {
			badge.classList.add(decoration.badgeClassName, decoration.iconClassName);
			badge.setAttribute('aria-hidden', 'true');
			name.append(badge);
		}
		if (decoration.tooltip) {
			row.title = item.name + ' • ' + decoration.tooltip;
			row.setAttribute('aria-description', decoration.tooltip);
		}
		store.add(toDisposable(() => {
			badge?.remove();
			label.classList.remove(decoration.labelClassName, 'sf-strike');
			row.title = item.name;
			row.removeAttribute('aria-description');
		}));
	}

	// Both layouts virtualize by row. Keep the same DOM nodes across mouse clicks and metadata updates.
	private render(scroll?: number): void {
		this.perRow = this.preferences.grid ? Math.max(1, Math.floor(this.viewport.clientWidth / 124)) : 1;
		this.canvas.style.height = `${Math.ceil(this.visible.length / this.perRow) * this.rowHeight}px`;
		if (scroll !== undefined) { this.viewport.scrollTop = scroll; }
		const start = Math.max(0, Math.floor(this.viewport.scrollTop / this.rowHeight) - 2) * this.perRow;
		const end = (Math.ceil((this.viewport.scrollTop + this.viewport.clientHeight) / this.rowHeight) + 2) * this.perRow;
		const window = new Set(this.visible.slice(start, end));
		for (const [item, row] of this.rows) {
			if (!window.has(item)) {
				this.rowDecorations.get(item)?.dispose();
				this.rowDecorations.delete(item);
				row.remove(); this.rows.delete(item);
			}
		}
		this.viewport.removeAttribute('aria-activedescendant');
		let index = start;
		for (const item of window) {
			const row = this.rows.get(item) ?? this.createRow(item);
			row.dataset.index = String(index);
			row.id = this.rowId + index;
			row.style.top = `${Math.floor(index / this.perRow) * this.rowHeight}px`;
			row.style.left = `${index % this.perRow * 100 / this.perRow}%`;
			row.style.width = `${100 / this.perRow}%`;
			row.style.height = `${this.rowHeight}px`;
			row.classList.toggle('sf-cut', !!this.operations?.isCut(item.resource));
			row.setAttribute('aria-selected', String(this.selected.has(item.name)));
			row.setAttribute('aria-posinset', String(++index)); row.setAttribute('aria-setsize', String(this.visible.length));
			if (item.name === this.position.selected) { this.viewport.setAttribute('aria-activedescendant', row.id); }
		}
		if (!this.preferences.grid) { this.loadMetadata(window); }
	}

	private createRow(item: FolderItem): HTMLElement {
		const row = element('div', 'sf-item'); row.setAttribute('role', 'option'); row.title = item.name;
		row.draggable = true;
		const theme = this.theme.getFileIconTheme();
		const glyph = (item.directory ? theme.hasFolderIcons : theme.hasFileIcons)
			? element('span', 'sf-icon ' + getIconClasses(this.models, this.languages, item.resource, item.directory ? FileKind.FOLDER : FileKind.FILE).join(' '))
			: icon(item.directory ? 'folder' : 'file');
		glyph.classList.add('sf-icon');
		const name = element('span', 'sf-name');
		const label = element('span', 'sf-label');
		const dot = item.directory ? -1 : item.name.lastIndexOf('.');
		if (dot > 0 && dot < item.name.length - 1) {
			label.append(element('span', 'sf-stem', item.name.slice(0, dot)), element('span', 'sf-extension', item.name.slice(dot)));
		} else { label.textContent = item.name; }
		name.append(glyph, label);
		row.append(name, element('span', 'sf-modified'), element('span', 'sf-type', item.type), element('span', 'sf-size'));
		this.canvas.append(row); this.rows.set(item, row); this.metadata(item);
		this.decorate(item, row);
		return row;
	}

	private metadata(item: FolderItem): void {
		const row = this.rows.get(item);
		if (!row) { return; }
		row.children[1].textContent = item.modified ? this.date.format(item.modified) : '';
		row.children[3].textContent = item.size === undefined ? '' : ByteSize.formatSize(item.size);
	}

	private readonly requested = new WeakSet<FolderItem>();
	private readonly pending = new Set<FolderItem>();
	private fetching = false;
	private loadMetadata(items: Iterable<FolderItem>): void {
		for (const item of items) {
			if (!item.link && !this.requested.has(item)) { this.requested.add(item); this.pending.add(item); }
		}
		if (!this.fetching && this.pending.size) { void this.fetchMetadata(); }
	}

	private async fetchMetadata(): Promise<void> {
		this.fetching = true;
		try {
			while (this.pending.size && !this._store.isDisposed) {
				const batch: FolderItem[] = [];
				for (const item of this.pending) { this.pending.delete(item); batch.push(item); if (batch.length === 12) { break; } }
				await Promise.all(batch.map(async item => {
					try {
						const stat = await this.files.stat(item.resource);
						item.modified = stat.mtime;
						if (!item.directory) { item.size = stat.size; }
						this.metadata(item);
					} catch { /* Keep unreadable entries in the list. */ }
				}));
			}
			if (!this._store.isDisposed && (this.preferences.sort === 'size' || this.preferences.sort === 'modified')) {
				this.visible = visibleItems(this.items, this.position.filter, this.preferences); this.render();
			}
		} finally { this.fetching = false; }
	}
}
