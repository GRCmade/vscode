/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/studioFolder.css';
import { addDisposableListener, Dimension, getWindow } from '../../../../base/browser/dom.js';
import { StandardMouseEvent } from '../../../../base/browser/mouseEvent.js';
import { Separator, SubmenuAction, toAction } from '../../../../base/common/actions.js';
import { RunOnceScheduler } from '../../../../base/common/async.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { Disposable, DisposableStore, MutableDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { isMacintosh, isNative } from '../../../../base/common/platform.js';
import { extUri, joinPath } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { ILanguageService } from '../../../../editor/common/languages/language.js';
import { getIconClasses } from '../../../../editor/common/services/getIconClasses.js';
import { IModelService } from '../../../../editor/common/services/model.js';
import { IClipboardService } from '../../../../platform/clipboard/common/clipboardService.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IContextMenuService } from '../../../../platform/contextview/browser/contextView.js';
import { IEditorOptions } from '../../../../platform/editor/common/editor.js';
import { ByteSize, FileKind, IFileService } from '../../../../platform/files/common/files.js';
import { SyncDescriptor } from '../../../../platform/instantiation/common/descriptors.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { ILabelService } from '../../../../platform/label/common/label.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IOpenerService } from '../../../../platform/opener/common/opener.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { ITelemetryService } from '../../../../platform/telemetry/common/telemetry.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { IWorkspaceContextService, IWorkspaceFolder } from '../../../../platform/workspace/common/workspace.js';
import { EditorPaneDescriptor, IEditorPaneRegistry } from '../../../browser/editor.js';
import { EditorPane } from '../../../browser/parts/editor/editorPane.js';
import { studioModeState } from '../../../browser/parts/studioMode.js';
import { button, element, icon } from '../../../browser/studioUiElements.js';
import { EditorExtensions, EditorInputCapabilities, IEditorOpenContext, IUntypedEditorInput } from '../../../common/editor.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { IEditorGroup } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { columns, FolderItem, FolderPosition, FolderPreferences, insideFolder, readFolder, SortColumn, visibleItems } from './studioFolderModel.js';

// Recreated only after inspection. Never serialize a folder browser as an IDE tab.
export class StudioFolderInput extends EditorInput {
	override get typeId(): string { return 'studio.folder'; }
	readonly resource = undefined;
	override get capabilities(): EditorInputCapabilities { return EditorInputCapabilities.Singleton | EditorInputCapabilities.Readonly; }
	override getName(): string { return studioModeState.state.labels.folder; }
	override matches(other: EditorInput | IUntypedEditorInput): boolean { return other instanceof StudioFolderInput; }
}

class StudioFolderEditor extends EditorPane {
	static readonly ID = 'studio.folderEditor';
	private readonly browser = this._register(new MutableDisposable<FolderBrowser>());
	private host!: HTMLElement;

	constructor(group: IEditorGroup,
		@ITelemetryService telemetry: ITelemetryService,
		@IThemeService theme: IThemeService,
		@IStorageService storage: IStorageService,
		@IInstantiationService private readonly instantiation: IInstantiationService,
		@IWorkspaceContextService private readonly workspace: IWorkspaceContextService,
	) { super(StudioFolderEditor.ID, group, telemetry, theme, storage); }

	protected createEditor(parent: HTMLElement): void { this.host = parent; }
	override async setInput(input: StudioFolderInput, options: IEditorOptions | undefined, context: IEditorOpenContext, token: CancellationToken): Promise<void> {
		await super.setInput(input, options, context, token);
		const folders = this.workspace.getWorkspace().folders;
		if (!token.isCancellationRequested && this.input === input && folders.length === 1 && !this.browser.value) {
			this.browser.value = this.instantiation.createInstance(FolderBrowser, this.host, folders[0]);
		}
	}
	layout(size: Dimension): void { this.host.style.height = `${size.height}px`; this.browser.value?.layout(); }
	override clearInput(): void { this.browser.clear(); super.clearInput(); }
	override focus(): void { this.browser.value?.focus(); }
}

Registry.as<IEditorPaneRegistry>(EditorExtensions.EditorPane).registerEditorPane(
	EditorPaneDescriptor.create(StudioFolderEditor, StudioFolderEditor.ID, 'Studio'), [new SyncDescriptor(StudioFolderInput)]);

const stateKey = 'studio.folderBrowser';
const initialPosition = (path = ''): FolderPosition => ({ path, scroll: 0, filter: '' });

class FolderBrowser extends Disposable {
	private readonly labels = studioModeState.state.labels;
	private readonly surface = element('section', 'studio-folder');
	private readonly caption = element('strong');
	private readonly crumbs = element('nav', 'sf-crumbs');
	private readonly filter = element('input');
	private readonly header = element('div', 'sf-columns');
	private readonly viewport = element('div', 'sf-viewport show-file-icons');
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
	private error = '';
	private perRow = 1;
	private readonly rows = new Map<FolderItem, HTMLElement>();

	constructor(parent: HTMLElement, private readonly root: IWorkspaceFolder,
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
	) {
		super();
		const saved = storage.getObject<FolderPreferences & FolderPosition>(stateKey, StorageScope.WORKSPACE);
		this.preferences = { grid: !!saved?.grid, showDotFiles: saved?.showDotFiles !== false,
			sort: saved && columns.includes(saved.sort) ? saved.sort : 'name', descending: !!saved?.descending };
		const title = element('header');
		title.append(icon('folder-opened'), this.caption);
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
		const options = control('folderOptions', 'ellipsis', () => this.optionsMenu());
		options.setAttribute('aria-haspopup', 'menu');
		toolbar.append(control('back', 'chevron-left', () => this.history('back')), control('forward', 'chevron-right', () => this.history('forward')),
			control('up', 'arrow-up', () => this.up()), this.crumbs, control('refresh', 'refresh', () => this.refresh.schedule(0)),
			search, control('showDotFiles', 'eye', () => this.toggleDotFiles()),
			control('sort', 'sort-precedence', () => this.menu.showContextMenu({ getAnchor: () => this.controls.get('sort')!, getActions: () => this.sortActions() })), views, options);
		for (const id of columns) {
			const column = button(this.labels[id], '', () => this.sort(id), `sf-${id}`);
			column.append(icon('chevron-up')); this.header.append(column);
		}
		this.viewport.tabIndex = 0;
		this.viewport.setAttribute('role', 'listbox'); this.viewport.setAttribute('aria-label', root.name);
		this.viewport.append(this.canvas, this.message);
		this.status.setAttribute('role', 'status');
		this.surface.append(title, toolbar, this.header, this.viewport, this.status);
		parent.append(this.surface);
		this._register(toDisposable(() => { ++this.revision; this.save(); this.surface.remove(); }));
		this._register(storage.onWillSaveState(() => this.save()));
		this._register(theme.onDidFileIconThemeChange(() => { this.clearRows(); this.render(); }));
		this._register(addDisposableListener(this.filter, 'input', () => { this.position.filter = this.filter.value; this.update(0); }));
		this._register(addDisposableListener(this.viewport, 'scroll', () => { this.paint.schedule(); this.saveLater.schedule(); }));
		this._register(addDisposableListener(this.viewport, 'keydown', event => this.keydown(event)));
		this._register(addDisposableListener(this.viewport, 'click', event => {
			const item = this.at(event);
			this.select(item); this.viewport.focus({ preventScroll: true });
		}));
		this._register(addDisposableListener(this.viewport, 'dblclick', event => { const item = this.at(event); if (item) { void this.open(item); } }));
		this._register(addDisposableListener(this.viewport, 'contextmenu', event => {
			const item = this.at(event);
			if (item) { event.preventDefault(); event.stopPropagation(); this.select(item); this.itemMenu(item, event); }
		}));
		this.navigation();
		const start = initialPosition(typeof saved?.path === 'string' ? saved.path : '');
		start.selected = saved?.selected; start.scroll = saved?.scroll ?? 0;
		void this.navigate(start, 'restore');
	}

	focus(): void { this.viewport.focus({ preventScroll: true }); }

	layout(): void {
		this.crumbs.scrollLeft = this.crumbs.scrollWidth;
		this.render();
	}

	private save(): void {
		this.storage.store(stateKey, { ...this.preferences, path: this.position.path, selected: this.position.selected, scroll: this.viewport.scrollTop }, StorageScope.WORKSPACE, StorageTarget.MACHINE);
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
		const revision = ++this.revision;
		this.refresh.cancel();
		this.navigating = true;
		this.viewport.setAttribute('aria-busy', 'true');
		if (!this.items.length) { this.message.textContent = this.labels.loading; }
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
				this.filter.value = next.filter;
				this.items = items;
				this.navigation();
			}
			this.watch(directory);
			this.update(next.scroll);
			if (action === 'open' && next.selected) { this.revealSelection(); }
			if (action !== 'refresh' && action !== 'restore') { this.focus(); }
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
			if (revision === this.revision) { this.navigating = false; this.viewport.setAttribute('aria-busy', 'false'); }
		}
	}

	private watch(directory: URI): void {
		if (extUri.isEqual(this.watched, directory)) { return; }
		this.watched = directory;
		this.watcher.clear();
		const watcher = this.watcher.add(this.files.createWatcher(directory, { recursive: false, excludes: [] }));
		const changed = () => this.refresh.schedule();
		this.watcher.add(watcher.onDidChange(changed));
		this.watcher.add(this.files.onDidFilesChange(change => {
			const child = (uri: URI) => extUri.isEqual(extUri.dirname(uri), directory);
			if (change.contains(directory) || change.rawAdded.some(child) || change.rawUpdated.some(child) || change.rawDeleted.some(child)) { changed(); }
		}));
		// A provider may install the non-recursive watch asynchronously, after the first listing.
		this.refresh.schedule(350);
	}

	private async open(item: FolderItem, external = false): Promise<void> {
		if (item.directory) {
			await this.navigate(initialPosition(extUri.relativePath(this.root.uri, item.resource)!));
			return;
		}
		try {
			if (!await insideFolder(this.files, this.root.uri, item.resource)) { throw new Error(this.labels.outsideFolder); }
			if (this._store.isDisposed || !this.items.includes(item)) { return; }
			if (external) { await this.opener.open(item.resource, { openExternal: true, fromUserGesture: true }); }
			else { await this.editors.openEditor({ resource: item.resource, options: { pinned: true } }); }
		} catch (error) { this.notifications.error(error); this.refresh.schedule(); }
	}

	private itemMenu(item: FolderItem, event?: MouseEvent): void {
		const local = isNative && item.resource.scheme === 'file' && !item.resource.authority;
		const action = (id: string, run: () => Promise<unknown>) => toAction({ id: `studio.folder.${id}`, label: this.labels[id], run });
		this.menu.showContextMenu({
			getAnchor: () => event ? new StandardMouseEvent(getWindow(this.surface), event) : this.rows.get(item) ?? this.viewport,
			getActions: () => [action('open', () => this.open(item)),
				...(local && !item.directory ? [action('openExternal', () => this.open(item, true))] : []),
				action('copyPath', () => this.clipboard.writeText(this.paths.getUriLabel(item.resource))),
				...(local ? [action('reveal', () => this.commands.executeCommand('revealFileInOS', item.resource))] : [])],
		});
	}

	private toggleDotFiles(): void {
		this.preferences.showDotFiles = !this.preferences.showDotFiles;
		this.update(0);
	}

	private optionsMenu(): void {
		this.menu.showContextMenu({ getAnchor: () => this.controls.get('folderOptions')!, getActions: () => [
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

	private select(item: FolderItem | undefined): void {
		this.position.selected = item?.name; this.render(); this.saveLater.schedule();
	}

	private revealSelection(): void {
		const index = this.visible.findIndex(item => item.name === this.position.selected);
		if (index < 0) { return; }
		const top = Math.floor(index / this.perRow) * this.rowHeight;
		this.viewport.scrollTop = Math.min(top, Math.max(this.viewport.scrollTop, top + this.rowHeight - this.viewport.clientHeight));
		this.render();
	}

	private keydown(event: KeyboardEvent): void {
		const key = event.key;
		const index = this.visible.findIndex(item => item.name === this.position.selected);
		if (event.altKey && key === 'ArrowLeft' || isMacintosh && event.metaKey && key === '[') { this.history('back'); }
		else if (event.altKey && key === 'ArrowRight' || isMacintosh && event.metaKey && key === ']') { this.history('forward'); }
		else if ((event.altKey || isMacintosh && event.metaKey) && key === 'ArrowUp' || key === 'Backspace') { this.up(); }
		else if (key === 'Enter' && index >= 0) { void this.open(this.visible[index]); }
		else if ((key === 'ContextMenu' || key === 'F10' && event.shiftKey) && index >= 0) { this.itemMenu(this.visible[index]); }
		else if (key === 'Home' || key === 'End' || ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(key)) {
			const delta = key === 'ArrowDown' ? this.perRow : key === 'ArrowUp' ? -this.perRow : key === 'ArrowRight' ? 1 : -1;
			const next = key === 'End' ? this.visible.length - 1 : key === 'Home' || index < 0 ? 0 : index + delta;
			this.select(this.visible[Math.max(0, Math.min(next, this.visible.length - 1))]); this.revealSelection();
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
		if (!this.visible.some(item => item.name === this.position.selected)) { this.position.selected = undefined; }
		const count = this.visible.length;
		this.message.hidden = count > 0;
		this.message.textContent = this.error || (this.items.length ? this.labels.noMatches : this.labels.emptyFolder);
		this.status.textContent = this.error || (count === 1 ? this.labels.oneItem : this.labels.itemCount.replace('{0}', String(count)));
		this.status.title = this.status.textContent; this.status.classList.toggle('sf-error', !!this.error);
		this.render(scroll); this.saveLater.schedule();
		if (sort === 'size' || sort === 'modified') { this.loadMetadata(this.visible); }
	}

	private clearRows(): void { this.rows.clear(); this.canvas.replaceChildren(); }

	// Both layouts virtualize by row. Keep the same DOM nodes across mouse clicks and metadata updates.
	private render(scroll?: number): void {
		this.perRow = this.preferences.grid ? Math.max(1, Math.floor(this.viewport.clientWidth / 124)) : 1;
		this.canvas.style.height = `${Math.ceil(this.visible.length / this.perRow) * this.rowHeight}px`;
		if (scroll !== undefined) { this.viewport.scrollTop = scroll; }
		const start = Math.max(0, Math.floor(this.viewport.scrollTop / this.rowHeight) - 2) * this.perRow;
		const end = (Math.ceil((this.viewport.scrollTop + this.viewport.clientHeight) / this.rowHeight) + 2) * this.perRow;
		const window = new Set(this.visible.slice(start, end));
		for (const [item, row] of this.rows) {
			if (!window.has(item)) { row.remove(); this.rows.delete(item); }
		}
		this.viewport.removeAttribute('aria-activedescendant');
		let index = start;
		for (const item of window) {
			const row = this.rows.get(item) ?? this.createRow(item);
			row.dataset.index = String(index);
			row.id = `sf-item-${index}`;
			row.style.top = `${Math.floor(index / this.perRow) * this.rowHeight}px`;
			row.style.left = `${index % this.perRow * 100 / this.perRow}%`;
			row.style.width = `${100 / this.perRow}%`;
			row.style.height = `${this.rowHeight}px`;
			const selected = item.name === this.position.selected;
			row.setAttribute('aria-selected', String(selected));
			row.setAttribute('aria-posinset', String(++index)); row.setAttribute('aria-setsize', String(this.visible.length));
			if (selected) { this.viewport.setAttribute('aria-activedescendant', row.id); }
		}
		if (!this.preferences.grid) { this.loadMetadata(window); }
	}

	private createRow(item: FolderItem): HTMLElement {
		const row = element('div', 'sf-item'); row.setAttribute('role', 'option'); row.title = item.name;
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
