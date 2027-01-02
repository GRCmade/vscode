/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { addDisposableListener, EventType } from '../../base/browser/dom.js';
import { StandardMouseEvent } from '../../base/browser/mouseEvent.js';
import { Orientation, Sash } from '../../base/browser/ui/sash/sash.js';
import { mainWindow } from '../../base/browser/window.js';
import { toAction } from '../../base/common/actions.js';
import { RunOnceScheduler } from '../../base/common/async.js';
import { Disposable, DisposableStore, toDisposable } from '../../base/common/lifecycle.js';
import { Schemas } from '../../base/common/network.js';
import { URI } from '../../base/common/uri.js';
import { generateUuid } from '../../base/common/uuid.js';
import { BrowserViewUri } from '../../platform/browserView/common/browserViewUri.js';
import { CommandsRegistry, ICommandService } from '../../platform/commands/common/commands.js';
import type { IContextMenuService } from '../../platform/contextview/browser/contextView.js';
import { IFileDialogService } from '../../platform/dialogs/common/dialogs.js';
import type { IInstantiationService, ServicesAccessor } from '../../platform/instantiation/common/instantiation.js';
import type { INotificationService } from '../../platform/notification/common/notification.js';
import { IStorageService, StorageScope, StorageTarget } from '../../platform/storage/common/storage.js';
import { EditorResourceAccessor, GroupModelChangeKind, IUntypedEditorInput, SideBySideEditor } from '../common/editor.js';
import { EditorInput } from '../common/editor/editorInput.js';
import { studioBotIcon } from '../common/studioProjectIcons.js';
import { editorGroupToColumn } from '../services/editor/common/editorGroupColumn.js';
import { IEditorGroup, IEditorGroupsService, IEmbeddedEditorPart } from '../services/editor/common/editorGroupsService.js';
import { registerEditorOpenTarget } from '../services/editor/common/editorOpenTarget.js';
import { IEditorService, PreferredGroup } from '../services/editor/common/editorService.js';
import { FolderBrowser } from './studioFolderBrowser.js';
import { StudioLaunchpadSettingsTab, type SettingsTabServices } from './studioLaunchpadSettings.js';
import type { StudioFolderGit } from './studioSourceControl.js';
import { LaunchpadFolderGitTool, LaunchpadGitTool, type GitToolConnection, type GitTurn } from './studioLaunchpadGit.js';
import { button, element, icon, type LaunchpadLabel } from './studioLaunchpadPicker.js';

export interface EntryNavigation {
	requestId: string; projectId: string; entryId: string; runId?: string; conversationId?: string; turnId?: string; params?: Record<string, unknown>;
}
export type BotChatPreview = { kind: 'file'; uri: URI; view?: string; line?: number; column?: number; original?: URI }
	| { kind: 'browser'; url: string } | { kind: 'panel' | 'project' } | { kind: 'workbench'; target: EntryNavigation };

export type LaunchpadToolId = 'git' | 'editor' | 'settings' | 'assistant' | 'trace' | 'terminal' | 'browser' | 'project';

export interface BotChatToolsFolder {
	readonly uri: URI;
	readonly name: string;
	readonly fsPath?: string;
}

export interface BotChatToolsContext {
	readonly t: LaunchpadLabel;
	readonly kind: 'bot' | 'workflow' | 'kanban' | 'folder';
	readonly label: string;
	readonly id: string;
	readonly projectUri: string;
	readonly entryId?: string;
	readonly assistantEntry: string;
	readonly settingsServices: SettingsTabServices;
	readonly git?: GitToolConnection;
	readonly folderGit?: StudioFolderGit;
	readonly gitDraftFolders?: () => readonly URI[];
	readonly folderTarget: (tool?: LaunchpadToolId) => BotChatToolsFolder | undefined;
	readonly owner: () => string | null;
	readonly storage: IStorageService;
	readonly instantiation: IInstantiationService;
	readonly contextMenu: IContextMenuService;
	readonly notifications: INotificationService;
	readonly commands: ICommandService;
	readonly groups: IEditorGroupsService;
	readonly onDidChangeOpen?: (open: boolean) => void;
	readonly onDidCollapseFromButton?: () => void;
}

interface ToolDefinition {
	readonly id: LaunchpadToolId;
	readonly icon: string;
	readonly command?: true;
}

const toolDefinitions: readonly ToolDefinition[] = [
	{ id: 'editor', icon: 'code' },
	{ id: 'git', icon: 'source-control' },
	{ id: 'settings', icon: 'settings-gear' },
	{ id: 'assistant', icon: studioBotIcon },
	{ id: 'trace', icon: 'history' },
	{ id: 'terminal', icon: 'terminal' },
	{ id: 'browser', icon: 'globe', command: true },
	{ id: 'project', icon: 'folder-opened', command: true },
];

interface ToolPart {
	readonly part: IEmbeddedEditorPart;
	readonly host: HTMLElement;
	readonly disposables: DisposableStore;
	visible: boolean;
	lastSize?: { width: number; height: number };
}

const relevantModelChanges = new Set<GroupModelChangeKind>([
	GroupModelChangeKind.EDITOR_OPEN,
	GroupModelChangeKind.EDITOR_CLOSE,
	GroupModelChangeKind.EDITOR_ACTIVE,
	GroupModelChangeKind.EDITOR_DIRTY,
	GroupModelChangeKind.EDITOR_LABEL,
]);

function tryGetService<T>(accessor: ServicesAccessor, id: Parameters<ServicesAccessor['get']>[0]): T | undefined {
	try { return accessor.get(id) as T | undefined; }
	catch { return undefined; }
}

function editorProvidedViewType(editor: EditorInput | IUntypedEditorInput): string | undefined {
	const webview = (editor as { webview?: { providedViewType?: unknown } }).webview;
	return typeof webview?.providedViewType === 'string' ? webview.providedViewType : undefined;
}

const filesWidthKey = 'studio.launchpad.toolsFilesWidth';
const filesWidthProperty = '--lp-tools-files-width';

/** Full Steam-mode right-hand tools workspace owned by a live Workbench entry. */
export class BotChatTools extends Disposable {
	private readonly anchor = element('div', 'lp-chat-tools');
	private readonly header = element('header', 'lp-tools-header');
	private readonly tabList = element('div', 'lp-tools-tabs');
	private readonly addButton: HTMLButtonElement;
	private readonly filesButton: HTMLButtonElement;
	private readonly collapseButton: HTMLButtonElement;
	private readonly body = element('div', 'lp-tools-body');
	private readonly home = element('div', 'lp-tools-home');
	private readonly homeGrid = element('div', 'lp-tools-grid');
	private readonly empty = element('div', 'lp-tools-empty');
	private readonly stage = element('div', 'lp-tools-stage');
	private readonly editorSlot = element('div', 'lp-tools-editor-slot');
	private readonly filesResize = element('div', 'lp-tools-files-resize');
	private readonly filesPane = element('div', 'lp-tools-files-pane');
	private readonly parts = new Map<LaunchpadToolId, ToolPart>();
	private readonly tools = new Set<LaunchpadToolId>();
	private readonly populated = new Set<LaunchpadToolId>();
	private readonly tabListeners = this._register(new DisposableStore());
	private readonly resizeDrag = this._register(new DisposableStore());
	private readonly homeListeners = this._register(new DisposableStore());
	private readonly sync = this._register(new RunOnceScheduler(() => this.syncParts(), 0));
	private folderBrowser?: { uri: string; instance: FolderBrowser; resize: ResizeObserver; visible: boolean };
	private folderOverride?: BotChatToolsFolder;
	private lastDefaultFolderUri?: string;
	private git?: LaunchpadGitTool;
	private settings?: StudioLaunchpadSettingsTab;
	private folderSCM?: LaunchpadFolderGitTool;
	private active?: LaunchpadToolId;
	private visible = true;
	private paneOpen = false;
	private emptyEditor = false;
	private filesOpen = false;
	private filesRequested?: boolean;
	private openingTool?: LaunchpadToolId;
	private openingPart?: LaunchpadToolId;
	private lastReportedOpen = false;
	private lastTabsKey = '';
	private lastHomeKey = '';

	constructor(parent: HTMLElement, private readonly ctx: BotChatToolsContext) {
		super();
		const { t } = ctx;
		this.anchor.hidden = true;
		this.anchor.setAttribute('role', 'region');
		this.anchor.setAttribute('aria-label', t('Tool Workspace', '工具工作区'));

		this.tabList.setAttribute('role', 'tablist');
		this.tabList.setAttribute('aria-label', t('Tool Workspace', '工具工作区'));
		this.tabList.addEventListener('contextmenu', event => this.showTabContextMenu(event));

		this.addButton = button('', 'add', () => this.showAddMenu(), 'lp-tool lp-tools-add');
		this.addButton.title = this.addButton.ariaLabel = t('Open Tool', '打开工具');
		this.addButton.setAttribute('aria-haspopup', 'menu');

		this.filesButton = button('', 'files', () => this.toggleFiles(), 'lp-tool lp-tools-files');
		this.filesButton.title = this.filesButton.ariaLabel = t('Files', '文件');
		this.filesButton.hidden = true;

		this.collapseButton = button('', 'layout-sidebar-right', () => {
			const focused = this.collapseButton.ownerDocument.activeElement === this.collapseButton;
			this.setOpen(false);
			if (focused) { this.ctx.onDidCollapseFromButton?.(); }
		}, 'lp-tool lp-tools-close');
		this.collapseButton.title = this.collapseButton.ariaLabel = t('Hide Tools', '隐藏工具');
		this.collapseButton.setAttribute('aria-expanded', 'true');

		const actions = element('div', 'lp-tools-actions');
		actions.append(this.filesButton, this.collapseButton);
		this.header.append(this.tabList, this.addButton, actions);

		const homeContent = element('div', 'lp-tools-home-content');
		const emblem = icon('tools');
		emblem.classList.add('lp-tools-emblem');
		homeContent.append(emblem, element('h2', '', t('Open Tools', '打开工具')),
			element('p', '', t('Everything you need for your project, in one place.', '在这里打开项目所需的工具。')),
			this.homeGrid);
		this.home.append(homeContent);

		const emptyIcon = icon('code');
		const emptyActions = element('div', 'lp-tools-empty-actions');
		const openFileBtn = button(t('Open File', '打开文件'), 'folder-opened', () => void this.pickAndOpenFile(), 'lp-primary');
		const newFileBtn = button(t('New File', '新建文件'), 'new-file', () => void this.openUntitledFile(), 'lp-outline');
		emptyActions.append(openFileBtn, newFileBtn);
		this.empty.append(emptyIcon, element('p', '', t('Open a file from the project folder or create a new file to start editing.', '从项目文件列表或打开文件选择要编辑的文件。')), emptyActions);
		this.empty.hidden = true;

		this.filesPane.hidden = true;
		this.filesPane.id = generateUuid();
		this.filesResize.hidden = true;
		this.filesResize.tabIndex = 0;
		this.filesResize.setAttribute('role', 'separator');
		this.filesResize.setAttribute('aria-orientation', 'vertical');
		this.filesResize.setAttribute('aria-controls', this.filesPane.id);
		this.filesResize.ariaLabel = t('Resize file list', '调整文件列表宽度');
		this.editorSlot.append(this.filesResize);
		this.stage.append(this.editorSlot, this.filesPane);
		this.stage.hidden = true;
		this.body.append(this.home, this.stage);
		this.anchor.append(this.header, this.body);
		parent.append(this.anchor);

		this.bindWidthSash(new Sash(this.anchor, { getVerticalSashLeft: () => -3 }, { orientation: Orientation.VERTICAL, size: 6 }),
			this.anchor, '--preview-width');
		this.bindWidthSash(new Sash(this.filesResize, { getVerticalSashLeft: () => 4 }, { orientation: Orientation.VERTICAL, size: 8 }),
			this.filesPane, filesWidthProperty, () => this.saveFilesWidth());
		this.filesResize.onkeydown = event => {
			if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) { return; }
			if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') { return; }
			event.preventDefault();
			event.stopPropagation();
			const width = this.filesPane.offsetWidth + (event.key === 'ArrowLeft' ? 12 : -12);
			this.filesPane.style.setProperty(filesWidthProperty, width + 'px');
			this.saveFilesWidth();
		};

		const observer = new mainWindow.ResizeObserver(() => {
			this.resize();
			if (!this.filesResize.hidden && this.stage.clientWidth) {
				this.filesResize.setAttribute('aria-valuenow', String(Math.round(100 * this.filesPane.offsetWidth / this.stage.clientWidth)));
			}
		});
		observer.observe(this.editorSlot);
		observer.observe(this.filesPane);
		this._register(toDisposable(() => {
			observer.disconnect();
			this.disposeFolderBrowser();
			this.disposeGit();
			this.settings?.dispose();
			for (const entry of this.parts.values()) { entry.disposables.dispose(); entry.host.remove(); }
			this.parts.clear();
			this.anchor.remove();
		}));

		this._register(registerEditorOpenTarget((editor, preferred) => this.routeEditorTarget(editor, preferred)));
		this.lastDefaultFolderUri = ctx.folderTarget()?.uri.toString();
		this.renderHome();
		this.renderTabs();
	}

	private bindWidthSash(sash: Sash, pane: HTMLElement, property: string, save?: () => void): void {
		this._register(sash);
		const drag = this.resizeDrag;
		this._register(sash.onDidStart(() => {
			drag.clear();
			const width = pane.offsetWidth;
			// The outer split resizes both the project iframe and the embedded editor.
			// Move only the guide until release. The inner file list still resizes live.
			const preview = pane === this.anchor ? element('div', 'lp-tools-resize-preview') : undefined;
			if (preview) {
				preview.setAttribute('aria-hidden', 'true');
				drag.add(toDisposable(() => preview.remove()));
				drag.add(addDisposableListener(mainWindow, EventType.BLUR, () => drag.clear()));
				drag.add(addDisposableListener(mainWindow, EventType.KEY_DOWN, event => {
					if (event.key === 'Escape') {
						event.preventDefault();
						event.stopPropagation();
						drag.clear();
					}
				}, true));
			}
			let pendingWidth: number | undefined;
			let frame: number | undefined;
			const paint = () => {
				frame = undefined;
				if (pendingWidth === undefined) { return; }
				(preview ?? pane).style.setProperty(property, `${pendingWidth}px`);
				if (preview && !preview.parentElement) { pane.parentElement?.append(preview); }
			};
			drag.add(toDisposable(() => {
				if (frame !== undefined) { mainWindow.cancelAnimationFrame(frame); }
			}));
			drag.add(sash.onDidChange(({ startX, currentX }) => {
				if (pendingWidth === undefined && startX === currentX) { return; }
				pendingWidth = width + startX - currentX;
				if (frame === undefined) { frame = mainWindow.requestAnimationFrame(paint); }
			}));
			drag.add(sash.onDidEnd(() => {
				drag.clear();
				if (pendingWidth === undefined || (preview && pendingWidth === width)) { return; }
				pane.style.setProperty(property, `${pendingWidth}px`);
				save?.();
			}));
		}));
		this._register(sash.onDidReset(() => {
			drag.clear();
			pane.style.removeProperty(property);
			save?.();
		}));
		sash.layout();
	}

	private saveFilesWidth(): void {
		if (!this.filesPane.style.getPropertyValue(filesWidthProperty)) {
			this.ctx.storage.remove(filesWidthKey, StorageScope.PROFILE);
			return;
		}
		// Keep the bounded value on release, but let a temporarily narrow window shrink it without saving.
		const width = this.filesPane.offsetWidth;
		if (!width || this.filesResize.hidden) { return; }
		this.filesPane.style.setProperty(filesWidthProperty, width + 'px');
		this.ctx.storage.store(filesWidthKey, width, StorageScope.PROFILE, StorageTarget.MACHINE);
	}

	get isOpen(): boolean { return this.paneOpen; }

	focusCollapse(): void {
		if (this.paneOpen && this.visible && !this.anchor.hidden) {
			this.collapseButton.focus({ preventScroll: true });
		}
	}

	get dirty(): boolean {
		for (const { part } of this.parts.values()) {
			if (part.activeGroup.editors.some(editor => editor.isDirty())) { return true; }
		}
		return false;
	}

	setVisible(visible: boolean): void {
		if (this.visible === visible) { return; }
		this.visible = visible;
		this.layout();
	}

	setOpen(open: boolean): void {
		if (this.paneOpen === open) {
			if (open && this.visible) { this.layout(); }
			return;
		}
		this.paneOpen = open;
		if (open && !this.active && this.tools.size) {
			this.active = [...this.tools].at(-1);
		}
		this.renderHome();
		this.renderTabs();
		this.layout();
	}

	refreshContext(): void {
		const nextDefault = this.ctx.folderTarget()?.uri.toString();
		const folderChanged = nextDefault !== this.lastDefaultFolderUri;
		if (folderChanged) {
			this.lastDefaultFolderUri = nextDefault;
			this.folderOverride = undefined;
		}
		const homeChanged = this.renderHome();
		if (this.paneOpen && this.visible && (folderChanged || homeChanged)) {
			this.layout();
		}
	}

	async openFolder(folder: BotChatToolsFolder): Promise<void> {
		if (this._store.isDisposed) { return; }
		const defaultFolder = this.ctx.folderTarget();
		this.lastDefaultFolderUri = defaultFolder?.uri.toString();
		this.folderOverride = defaultFolder && defaultFolder.uri.toString() === folder.uri.toString() ? undefined : folder;
		this.paneOpen = true;
		this.tools.add('editor');
		this.active = 'editor';
		const existing = this.parts.get('editor');
		if (!existing || !existing.part.activeGroup.editors.length) {
			this.emptyEditor = true;
		}
		this.filesOpen = true;
		this.filesRequested = true;
		this.renderHome();
		this.renderTabs();
		this.layout();
	}

	private activeFolder(tool?: LaunchpadToolId): BotChatToolsFolder | undefined {
		return this.folderOverride ?? this.ctx.folderTarget(tool);
	}

	private toolTitle(id: LaunchpadToolId): string {
		const { t } = this.ctx;
		switch (id) {
			case 'editor': return t('Editor', '编辑器');
			case 'git': return 'Git';
			case 'settings': return t('Settings', '设置');
			case 'assistant': return t('steamharness assistant', 'steamharness 助手');
			case 'trace': return t('Run Trace', '运行追踪');
			case 'terminal': return t('Terminal', '终端');
			case 'browser': return t('Browser', '浏览器');
			case 'project': return t('Open Other Project', '打开其他项目');
		}
	}

	private toolHint(id: LaunchpadToolId): string {
		const { t } = this.ctx;
		switch (id) {
			case 'editor': return t('Browse and edit current project files', '浏览并编辑当前项目文件');
			case 'git': return t('Review changes and manage source control', '查看变更并管理源代码');
			case 'settings': return t('Manage Studio settings', '管理 Studio 设置');
			case 'assistant': return t('Work with steamharness assistant', '使用 steamharness 助手协作');
			case 'trace': return t('Inspect execution history and logs', '查看运行历史和日志');
			case 'terminal': return t('Run commands in your project', '在当前项目中运行命令');
			case 'browser': return t('Browse a website in a workspace tab', '在工作区标签页中浏览网页');
			case 'project': return t('Run another project in a workspace tab', '在工作区标签页中运行其他项目');
		}
	}

	private isToolAvailable(id: LaunchpadToolId, opening = false): boolean {
		switch (id) {
			case 'git':
				return !!this.ctx.git?.current()?.repository || !!this.ctx.folderGit?.status;
			case 'editor':
			case 'settings':
			case 'browser':
				return true;
			case 'assistant':
				return !!CommandsRegistry.getCommand('studio.createToolInstance');
			case 'trace':
				// Plain boards have no history. Only offer the tool after an embedded entry opened it.
				return (this.ctx.kind === 'bot' || this.ctx.kind === 'workflow' || this.ctx.kind === 'kanban' && (opening || this.tools.has('trace')))
					&& !!CommandsRegistry.getCommand('studio.createToolInstance');
			case 'terminal':
				return !!CommandsRegistry.getCommand('studio.internalCreateLaunchpadTerminal');
			case 'project':
				return !!CommandsRegistry.getCommand('studio.openProjectInTab');
		}
	}

	private canShowFiles(): boolean {
		return (this.ctx.kind !== 'folder' || !!this.folderOverride) && !!this.activeFolder();
	}

	private partLabel(id: LaunchpadToolId): string {
		return id === 'editor' ? this.ctx.label : this.toolTitle(id);
	}

	private ensurePart(id: LaunchpadToolId): ToolPart {
		const existing = this.parts.get(id);
		if (existing) { return existing; }
		const disposables = new DisposableStore();
		const host = element('div', 'part editor lp-chat-editors lp-native-surface');
		const label = this.partLabel(id);
		host.dataset.tool = id;
		host.setAttribute('aria-label', label);
		host.hidden = true;
		this.editorSlot.append(host);
		const key = `workbench.parts.botChat.${this.ctx.id}${id === 'editor' ? '' : `.${id}`}`;
		const part = disposables.add(this.ctx.groups.createEmbeddedEditorPart(host, key, label, { persist: false }));
		disposables.add(part.enforceSingleGroup(part.activeGroup));
		disposables.add(part.enforcePartOptions({ showTabs: 'multiple', editorActionsLocation: 'default', enablePreview: true }));
		disposables.add(part.activeGroup.onDidActiveEditorChange(() => this.sync.schedule()));
		disposables.add(part.activeGroup.onDidCloseEditor(() => this.sync.schedule()));
		if ('onDidModelChange' in part.activeGroup && typeof part.activeGroup.onDidModelChange === 'function') {
			disposables.add(part.activeGroup.onDidModelChange(event => {
				if (!event || !('kind' in event) || relevantModelChanges.has(event.kind)) {
					this.sync.schedule();
				}
			}));
		}
		const entry: ToolPart = { part, host, disposables, visible: false };
		this.parts.set(id, entry);
		return entry;
	}

	private disposePart(id: LaunchpadToolId): void {
		const entry = this.parts.get(id);
		if (!entry) { return; }
		this.parts.delete(id);
		entry.disposables.dispose();
		entry.host.remove();
	}

	private classifyEditor(editor: EditorInput | IUntypedEditorInput): LaunchpadToolId | undefined {
		const viewType = editorProvidedViewType(editor);
		if (viewType) {
			if (viewType === 'studio.settings' || viewType === 'studio.login') { return undefined; }
			if (viewType === 'studio.tool.trace') { return 'trace'; }
			if (viewType === 'studio.tool.assistant') { return 'assistant'; }
			if (viewType === 'studio.projectTool' || viewType === 'studio.project') { return 'project'; }
			if (viewType === 'simpleBrowser.view') { return 'browser'; }
			if (viewType === 'studio.resourcePreview') { return 'editor'; }
		}
		const typeId = editor instanceof EditorInput ? editor.typeId : undefined;
		if (typeId === 'workbench.editors.terminal') { return 'terminal'; }
		if (typeId === 'workbench.editorinputs.browser') { return 'browser'; }
		if (typeId === 'workbench.editors.customEditorInput') { return 'editor'; }
		const resource = EditorResourceAccessor.getOriginalUri(editor, { supportSideBySide: SideBySideEditor.PRIMARY });
		if (resource) {
			if (resource.scheme === BrowserViewUri.scheme) { return 'browser'; }
			return 'editor';
		}
		return this.openingTool;
	}

	private routeEditorTarget(editor: EditorInput | IUntypedEditorInput, preferred: PreferredGroup | undefined): IEditorGroup | undefined {
		if (!this.visible || this._store.isDisposed) { return undefined; }
		const category = this.classifyEditor(editor);
		if (!category) { return undefined; }
		const explicit = typeof preferred === 'number' && preferred >= 0 ? this.ctx.groups.getGroup?.(preferred)
			: typeof preferred === 'object' ? preferred : undefined;
		if (explicit) {
			for (const entry of this.parts.values()) {
				if (entry.part.activeGroup === explicit) { return explicit; }
			}
			// Explicit target in another window or unrelated group should not be hijacked.
			return undefined;
		}
		// Only intercept implicit opens when this tools workspace is open or actively launching a tool.
		if (!this.paneOpen && !this.openingTool) { return undefined; }
		const entry = this.ensurePart(category);
		this.paneOpen = true;
		this.tools.add(category);
		this.active = category;
		if (category === 'editor') { this.emptyEditor = false; }
		if (!entry.part.activeGroup.editors.length) {
			this.openingPart = category;
		}
		this.renderTabs();
		this.layout();
		this.sync.schedule();
		return entry.part.activeGroup;
	}

	private tabLabel(id: LaunchpadToolId): string {
		if (id === 'project') {
			const part = this.parts.get(id)?.part;
			const active = part?.activeGroup.activeEditor ?? part?.activeGroup.editors[0];
			const name = active && typeof active.getName === 'function' ? active.getName() : undefined;
			if (name) { return name; }
		}
		return this.toolTitle(id);
	}

	private renderHome(): boolean {
		const available = toolDefinitions.filter(def => this.isToolAvailable(def.id));
		const key = available.map(def => def.id).join(',');
		if (key === this.lastHomeKey) { return false; }
		this.lastHomeKey = key;
		this.homeListeners.clear();
		this.homeGrid.replaceChildren();
		for (const def of available) {
			const title = this.toolTitle(def.id);
			const hint = this.toolHint(def.id);
			const card = button('', '', () => {
				void this.openTool(def.id).catch(error => this.ctx.notifications.error(error instanceof Error ? error.message : String(error)));
			}, 'lp-tools-card');
			card.dataset.tool = def.id;
			card.title = hint;
			card.append(icon(def.icon), element('span', 'lp-tools-card-label', title), element('span', 'lp-tools-card-hint', hint));
			this.homeGrid.append(card);
		}
		return true;
	}

	private renderTabs(): void {
		const ids = [...this.tools];
		const state = ids.map(id => {
			const isDirty = !!this.parts.get(id)?.part.activeGroup.editors.some(editor => editor.isDirty());
			return `${id}:${id === this.active ? 1 : 0}:${isDirty ? 1 : 0}:${this.tabLabel(id)}`;
		}).join('\n');
		if (state === this.lastTabsKey) { return; }
		this.lastTabsKey = state;
		this.tabListeners.clear();
		const activeEl = this.tabList.ownerDocument.activeElement;
		const focusedTab = activeEl instanceof HTMLElement && this.tabList.contains(activeEl)
			? activeEl.closest<HTMLElement>('[data-tool]')?.dataset.tool : undefined;
		this.tabList.replaceChildren();
		for (const [index, id] of ids.entries()) {
			const def = toolDefinitions.find(item => item.id === id);
			const label = this.tabLabel(id);
			const isActive = id === this.active;
			const isDirty = !!this.parts.get(id)?.part.activeGroup.editors.some(editor => editor.isDirty());
			const tab = element('div', 'lp-tools-tab');
			tab.dataset.tool = id;
			tab.classList.toggle('active', isActive);
			tab.classList.toggle('dirty', isDirty);

			const selectBtn = button('', '', () => { void this.selectTool(id); }, 'lp-tools-tab-select');
			selectBtn.setAttribute('role', 'tab');
			selectBtn.setAttribute('aria-selected', String(isActive));
			selectBtn.setAttribute('aria-label', label);
			selectBtn.title = label;
			selectBtn.tabIndex = id === (this.active ?? ids[0]) ? 0 : -1;
			selectBtn.append(icon(def?.icon ?? 'tools'), element('span', 'lp-tools-tab-label', label));

			const closeLabel = this.ctx.t(`Close ${label}`, `关闭 ${label}`);
			const closeBtn = button('', 'close', () => { void this.closeTool(id); }, 'lp-tools-tab-close');
			closeBtn.title = closeBtn.ariaLabel = closeLabel;

			tab.addEventListener('auxclick', event => {
				if (event.button === 1) { event.preventDefault(); void this.closeTool(id); }
			});
			selectBtn.addEventListener('keydown', event => {
				if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) { return; }
				let next: number | undefined;
				if (event.key === 'ArrowRight') { next = (index + 1) % ids.length; }
				else if (event.key === 'ArrowLeft') { next = (index - 1 + ids.length) % ids.length; }
				else if (event.key === 'Home') { next = 0; }
				else if (event.key === 'End') { next = ids.length - 1; }
				else if (event.key === 'Delete') {
					event.preventDefault();
					void this.closeTool(id).then(() => this.focusActiveTab());
					return;
				}
				if (next !== undefined) {
					event.preventDefault();
					void this.selectTool(ids[next]).then(() => this.focusActiveTab());
				}
			});
			tab.append(selectBtn, closeBtn);
			this.tabList.append(tab);
			if (id === focusedTab) { selectBtn.focus(); }
		}
	}

	private focusActiveTab(): void {
		(this.tabList.querySelector<HTMLButtonElement>('.active .lp-tools-tab-select') ?? this.addButton).focus();
	}

	private showAddMenu(): void {
		const actions = toolDefinitions.filter(def => this.isToolAvailable(def.id)).map(def => toAction({
			id: `studio.launchpadTools.open.${def.id}`,
			label: this.toolTitle(def.id),
			class: `codicon codicon-${def.icon}`,
			checked: !def.command ? this.tools.has(def.id) : undefined,
			run: () => this.openTool(def.id, def.command === true || (def.id === 'terminal' && this.tools.has('terminal'))),
		}));
		this.ctx.contextMenu.showContextMenu({
			getAnchor: () => this.addButton,
			getMenuClassName: () => 'studio-workbench-menu',
			getActions: () => actions,
		});
	}

	private showTabContextMenu(event: MouseEvent): void {
		event.preventDefault();
		event.stopPropagation();
		const target = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-tool]')?.dataset.tool as LaunchpadToolId | undefined ?? this.active;
		if (!target || !this.tools.has(target)) { return; }
		const { t } = this.ctx;
		this.ctx.contextMenu.showContextMenu({
			getAnchor: () => new StandardMouseEvent(mainWindow, event),
			getMenuClassName: () => 'studio-workbench-menu',
			getActions: () => [
				toAction({ id: 'studio.launchpadTools.close', label: t('Close', '关闭'), run: () => this.closeTool(target) }),
				toAction({ id: 'studio.launchpadTools.closeOthers', label: t('Close Others', '关闭其他'), enabled: this.tools.size > 1, run: () => this.closeOtherTools(target) }),
				toAction({ id: 'studio.launchpadTools.closeAll', label: t('Close All', '全部关闭'), run: () => this.closeAllTools() }),
			],
		});
	}

	private toggleFiles(): void {
		if (!this.canShowFiles() || this.active !== 'editor') { return; }
		this.filesOpen = !this.filesOpen;
		this.filesRequested = this.filesOpen;
		this.layout();
	}

	private updateFilesButton(): void {
		const show = this.paneOpen && this.active === 'editor' && this.canShowFiles();
		this.filesButton.hidden = !show;
		this.filesButton.setAttribute('aria-pressed', String(show && this.filesOpen));
	}

	private syncFileBrowser(show: boolean): void {
		this.filesPane.hidden = !show;
		if (!show) {
			if (this.folderBrowser?.visible) {
				this.folderBrowser.visible = false;
				this.folderBrowser.instance.setVisible(false);
			}
			return;
		}
		const folder = this.activeFolder();
		if (!folder) {
			this.filesPane.hidden = true;
			if (this.folderBrowser?.visible) {
				this.folderBrowser.visible = false;
				this.folderBrowser.instance.setVisible(false);
			}
			return;
		}
		const uriKey = folder.uri.toString();
		if (this.folderBrowser?.uri !== uriKey) {
			this.disposeFolderBrowser();
			const { t } = this.ctx;
			const instance = this.ctx.instantiation.createInstance(FolderBrowser, this.filesPane, { uri: folder.uri, name: folder.name }, {
				translate: t,
				stateKey: 'studio.launchpad.toolsFolderBrowser:' + JSON.stringify([this.ctx.owner(), uriKey]),
				labels: {
					loading: t('Loading folder…', '正在加载文件夹…'), folder: t('Folder', '文件夹'), file: t('File', '文件'),
					back: t('Back', '后退'), forward: t('Forward', '前进'), up: t('Up One Level', '返回上一级'), refresh: t('Refresh', '刷新'),
					filter: t('Filter this folder', '筛选当前文件夹'), list: t('List View', '列表视图'), grid: t('Icon View', '图标视图'),
					showDotFiles: t('Show Dotfiles', '显示以点开头的文件和文件夹'), folderOptions: t('Folder Options', '文件夹选项'),
					name: t('Name', '名称'), modified: t('Date Modified', '修改时间'), type: t('Type', '类型'), size: t('Size', '大小'), sort: t('Sort By', '排序方式'),
					emptyFolder: t('This folder is empty.', '此文件夹为空。'), noMatches: t('No matching items.', '没有匹配的文件或文件夹。'),
					itemCount: t('{0} items', '{0} 个项目'), oneItem: t('1 item', '1 个项目'),
					open: t('Open', '打开'), openExternal: t('Open with Default Application', '使用系统默认应用打开'),
					copyPath: t('Copy Path', '复制路径'), reveal: t('Reveal in File Manager', '在系统文件管理器中显示'),
					readError: t('Cannot read this folder.', '无法读取此文件夹。'),
					outsideFolder: t('This link does not resolve inside the workspace folder.', '此链接无法解析为工作区文件夹内的路径。'),
				},
				openFile: async (uri, view, original) => {
					if (!this.visible || this._store.isDisposed) { return; }
					await this.ctx.instantiation.invokeFunction(accessor => this.open(accessor, { kind: 'file', uri, view, original }));
				},
			});
			const resize = new mainWindow.ResizeObserver(() => {
				if (!this.filesPane.hidden && this.filesPane.clientWidth) { instance.layout(); }
			});
			resize.observe(this.filesPane);
			this.folderBrowser = { uri: uriKey, instance, resize, visible: true };
			void instance.ready.then(() => {
				if (this.folderBrowser?.instance === instance && !this.filesPane.hidden) { instance.layout(); }
			});
		} else if (!this.folderBrowser.visible) {
			this.folderBrowser.visible = true;
			this.folderBrowser.instance.setVisible(true);
			this.folderBrowser.instance.layout();
		}
	}

	private disposeFolderBrowser(): void {
		if (!this.folderBrowser) { return; }
		this.folderBrowser.resize.disconnect();
		this.folderBrowser.instance.dispose();
		this.folderBrowser = undefined;
		this.filesPane.replaceChildren();
	}

	async selectTool(id: LaunchpadToolId): Promise<void> {
		if (!this.tools.has(id)) { await this.openTool(id); return; }
		this.paneOpen = true;
		this.active = id;
		this.renderTabs();
		this.layout();
	}

	private disposeGit(): void {
		this.git?.dispose(); this.git = undefined;
		this.folderSCM?.dispose(); this.folderSCM = undefined;
	}

	openGit(turn?: GitTurn): void {
		if (!this.visible || this._store.isDisposed) { return; }
		if (this.ctx.folderGit?.status) {
			this.folderSCM ??= new LaunchpadFolderGitTool(this.body, this.ctx.folderGit, this.ctx.t);
		} else if (this.ctx.git?.current()?.repository) {
			if (this.git && !this.git.matches()) { this.disposeGit(); }
			this.git ??= new LaunchpadGitTool(this.body, this.ctx, this.ctx.git);
			this.git.show(turn);
		} else { return; }
		this.paneOpen = true;
		this.active = 'git';
		this.tools.add('git');
		this.renderTabs();
		this.layout();
	}

	refreshGit(completed = false): void {
		if (this.git && !this.git.matches() || this.folderSCM && !this.ctx.folderGit?.status) { void this.closeTool('git'); }
		else if (completed) { this.git?.turnCompleted(); }
		if (!this.active) { this.renderHome(); }
	}

	gitReply(requestId: string, result: { type?: string; status?: string }): void {
		this.git?.accept(requestId, result);
	}

	async openTool(id: LaunchpadToolId, forceNew = false): Promise<void> {
		if (this._store.isDisposed || !this.isToolAvailable(id, true)) { return; }
		if (id === 'git') { this.openGit(); return; }
		if (id === 'settings') {
			this.tools.add(id);
			await this.selectTool(id);
			return;
		}
		if (id === 'editor') {
			this.paneOpen = true;
			this.tools.add('editor');
			this.active = 'editor';
			const existing = this.parts.get('editor');
			if (!existing || !existing.part.activeGroup.editors.length) {
				if (forceNew) {
					await this.openUntitledFile();
					return;
				}
				this.emptyEditor = true;
				if (this.canShowFiles() && this.filesRequested === undefined) { this.filesOpen = true; }
			} else if (forceNew) {
				await this.openUntitledFile();
				return;
			}
			this.renderTabs();
			this.layout();
			return;
		}
		if (id === 'browser') {
			const existing = this.parts.get('browser');
			if (!forceNew && existing && existing.part.activeGroup.editors.length) {
				this.paneOpen = true;
				this.tools.add('browser');
				this.active = 'browser';
				this.renderTabs();
				this.layout();
				return;
			}
			await this.ctx.instantiation.invokeFunction(accessor => this.openBrowserTab(accessor));
			return;
		}
		if (id === 'terminal') {
			const entry = this.ensurePart('terminal');
			await entry.part.whenReady;
			if (this._store.isDisposed) { return; }
			if (!forceNew && entry.part.activeGroup.editors.length) {
				this.paneOpen = true;
				this.tools.add('terminal');
				this.active = 'terminal';
				this.renderTabs();
				this.layout();
				return;
			}
			this.paneOpen = true;
			this.tools.add('terminal');
			this.active = 'terminal';
			this.openingTool = 'terminal';
			this.openingPart = 'terminal';
			this.renderTabs();
			this.layout();
			try {
				await this.ctx.commands.executeCommand('studio.internalCreateLaunchpadTerminal', entry.part.activeGroup.id, this.activeFolder()?.fsPath);
			} finally {
				if (this.openingTool === 'terminal') { this.openingTool = undefined; }
				if (this.openingPart === 'terminal') { this.openingPart = undefined; }
			}
			this.syncParts();
			return;
		}
		if (id === 'trace') {
			const entry = this.ensurePart('trace');
			await entry.part.whenReady;
			if (this._store.isDisposed || !this.visible) { return; }
			if (!forceNew && (entry.part.activeGroup.editors.length || this.openingTool === 'trace')) {
				this.paneOpen = true;
				this.tools.add('trace');
				this.active = 'trace';
				this.renderTabs();
				this.layout();
				return;
			}
			this.paneOpen = true;
			this.tools.add('trace');
			this.active = 'trace';
			const projectKey = this.ctx.entryId ? `${this.ctx.projectUri}#entry=${this.ctx.entryId}` : this.ctx.projectUri;
			this.openingTool = 'trace';
			this.openingPart = 'trace';
			this.renderTabs();
			this.layout();
			try {
				await this.ctx.commands.executeCommand('studio.createToolInstance', 'trace', {
					viewColumn: editorGroupToColumn(this.ctx.groups, entry.part.activeGroup) + 1,
					projectUri: projectKey,
				});
			} finally {
				if (this.openingTool === 'trace') { this.openingTool = undefined; }
				if (this.openingPart === 'trace') { this.openingPart = undefined; }
			}
			this.syncParts();
			return;
		}
		if (id === 'assistant') {
			const entry = this.ensurePart('assistant');
			await entry.part.whenReady;
			if (this._store.isDisposed || !this.visible) { return; }
			if (!forceNew && (entry.part.activeGroup.editors.length || this.openingTool === 'assistant')) {
				this.paneOpen = true;
				this.tools.add('assistant');
				this.active = 'assistant';
				this.renderTabs();
				this.layout();
				return;
			}
			this.paneOpen = true;
			this.tools.add('assistant');
			this.active = 'assistant';
			this.openingTool = 'assistant';
			this.openingPart = 'assistant';
			this.renderTabs();
			this.layout();
			try {
				const folder = this.activeFolder('assistant');
				await this.ctx.commands.executeCommand('studio.createToolInstance', 'assistant', {
					viewColumn: editorGroupToColumn(this.ctx.groups, entry.part.activeGroup) + 1,
					workbench: true,
					...(forceNew ? {} : { assistantEntry: this.ctx.assistantEntry }),
					...(folder?.fsPath && { folderPath: folder.fsPath, folderName: folder.name }),
				});
			} finally {
				if (this.openingTool === 'assistant') { this.openingTool = undefined; }
				if (this.openingPart === 'assistant') { this.openingPart = undefined; }
			}
			this.syncParts();
			return;
		}
		if (id === 'project') {
			const existing = this.parts.get('project');
			if (!forceNew && existing && existing.part.activeGroup.editors.length) {
				this.paneOpen = true;
				this.tools.add('project');
				this.active = 'project';
				this.renderTabs();
				this.layout();
				return;
			}
			this.openingTool = 'project';
			try {
				await this.ctx.commands.executeCommand('studio.openProjectInTab');
			} finally {
				if (this.openingTool === 'project') { this.openingTool = undefined; }
			}
			this.syncParts();
		}
	}

	private async pickAndOpenFile(): Promise<void> {
		const folder = this.activeFolder();
		const picked = await this.ctx.instantiation.invokeFunction(async accessor => {
			const dialogs = tryGetService<IFileDialogService>(accessor, IFileDialogService);
			if (!dialogs) { return undefined; }
			return dialogs.showOpenDialog({
				canSelectFiles: true,
				canSelectFolders: false,
				canSelectMany: true,
				defaultUri: folder?.uri,
			});
		});
		if (!picked?.length || this._store.isDisposed || !this.visible) { return; }
		await this.ctx.instantiation.invokeFunction(async accessor => {
			for (const uri of picked) {
				await this.open(accessor, { kind: 'file', uri });
			}
		});
	}

	private async openUntitledFile(): Promise<void> {
		const entry = this.ensurePart('editor');
		await entry.part.whenReady;
		if (this._store.isDisposed || !this.visible) { return; }
		this.paneOpen = true;
		this.tools.add('editor');
		this.active = 'editor';
		this.emptyEditor = false;
		this.openingPart = 'editor';
		this.renderTabs();
		this.layout();
		try {
			await this.ctx.instantiation.invokeFunction(async accessor => {
				const editors = tryGetService<IEditorService>(accessor, IEditorService);
				await editors?.openEditor({ resource: undefined, options: { pinned: true } }, entry.part.activeGroup);
			});
		} finally {
			if (this.openingPart === 'editor') { this.openingPart = undefined; }
		}
		this.syncParts();
	}

	private async openBrowserTab(accessor: ServicesAccessor, url?: string): Promise<number | undefined> {
		const editors = tryGetService<IEditorService>(accessor, IEditorService);
		const commands = tryGetService<ICommandService>(accessor, ICommandService) ?? this.ctx.commands;
		const entry = this.ensurePart('browser');
		await entry.part.whenReady;
		if (!this.visible || this._store.isDisposed) { return undefined; }
		this.paneOpen = true;
		this.tools.add('browser');
		this.active = 'browser';
		this.openingPart = 'browser';
		this.renderTabs();
		this.layout();
		const group = entry.part.activeGroup;
		try {
			if (CommandsRegistry.getCommand('workbench.action.browser.open')) {
				const resource = BrowserViewUri.forId(generateUuid());
				if (!await editors?.openEditor({ resource, options: { pinned: true, ...(url ? { viewState: { url } } : {}) } }, group)) {
					this.syncParts();
					return undefined;
				}
			} else {
				this.openingTool = 'browser';
				try {
					await commands.executeCommand('simpleBrowser.show', url, { forceNew: true, viewColumn: editorGroupToColumn(this.ctx.groups, group) + 1 });
				} finally {
					if (this.openingTool === 'browser') { this.openingTool = undefined; }
				}
				if (!group.editors.length) {
					this.disposePart('browser');
					this.tools.delete('browser');
					if (this.active === 'browser') { this.active = [...this.tools].at(-1); }
					if (!this.tools.size) { this.paneOpen = false; }
					this.renderTabs();
					this.layout();
					return undefined;
				}
			}
		} finally {
			if (this.openingPart === 'browser') { this.openingPart = undefined; }
		}
		if (this._store.isDisposed || !this.visible) { return undefined; }
		this.populated.add('browser');
		this.renderTabs();
		this.layout();
		return editorGroupToColumn(this.ctx.groups, group) + 1;
	}

	async closeTool(id: LaunchpadToolId): Promise<boolean> {
		if (!this.tools.has(id)) { return false; }
		const entry = this.parts.get(id);
		if (entry) {
			const group = entry.part.activeGroup;
			if (typeof group.closeEditor === 'function') {
				for (const editor of [...group.editors]) {
					if (!await group.closeEditor(editor, { preserveFocus: true })) {
						this.syncParts();
						return false;
					}
					if (this._store.isDisposed) { return false; }
				}
			} else if ('close' in group && typeof (group as { close(): void }).close === 'function') {
				(group as { close(): void }).close();
			}
			if (!group.editors.length) {
				this.disposePart(id);
			}
		}
		if (id === 'git') { this.disposeGit(); }
		if (id === 'settings') { this.settings?.dispose(); this.settings = undefined; }
		this.tools.delete(id);
		this.populated.delete(id);
		if (id === 'editor') { this.emptyEditor = false; }
		if (this.active === id) {
			this.active = [...this.tools].at(-1);
		}
		if (!this.tools.size) {
			this.paneOpen = false;
		}
		this.renderTabs();
		this.layout();
		return true;
	}

	private async closeOtherTools(keep: LaunchpadToolId): Promise<void> {
		for (const id of [...this.tools]) {
			if (id !== keep && !await this.closeTool(id)) { break; }
		}
	}

	private async closeAllTools(): Promise<void> {
		for (const id of [...this.tools]) {
			if (!await this.closeTool(id)) { break; }
		}
	}

	private syncParts(): void {
		if (this._store.isDisposed) { return; }
		let closedAny = false;
		for (const [id, { part }] of [...this.parts]) {
			const hasEditors = part.activeGroup.editors.length > 0;
			if (hasEditors) {
				this.tools.add(id);
				this.populated.add(id);
				if (id === 'editor') { this.emptyEditor = false; }
				if (this.openingPart === id && this.openingTool !== id) { this.openingPart = undefined; }
			} else if (this.tools.has(id) && this.populated.has(id) && !(id === 'editor' && this.emptyEditor) && this.openingTool !== id && this.openingPart !== id) {
				this.tools.delete(id);
				this.populated.delete(id);
				this.disposePart(id);
				closedAny = true;
				if (this.active === id) { this.active = undefined; }
			}
		}
		if (!this.active && this.tools.size) {
			this.active = [...this.tools].at(-1);
		}
		if (closedAny && !this.tools.size) {
			this.paneOpen = false;
		}
		this.renderTabs();
		this.layout();
	}

	private layout(): void {
		const hidden = !this.visible || !this.paneOpen;
		if (this.anchor.hidden !== hidden) {
			if (hidden) { this.resizeDrag.clear(); }
			this.anchor.hidden = hidden;
		}
		const active = !hidden && this.active && this.tools.has(this.active) ? this.active : undefined;
		const activePart = active ? this.parts.get(active) : undefined;
		const hasInput = !!activePart && (activePart.part.activeGroup.editors.length > 0 || this.openingPart === active);
		const showHome = !hidden && !active;
		const showFiles = !hidden && active === 'editor' && this.filesOpen && this.canShowFiles();
		const showEmpty = !hidden && active === 'editor' && !hasInput && !showFiles;
		this.home.hidden = !showHome;
		this.stage.hidden = hidden || showHome || active === 'git' || active === 'settings';
		if (active === 'settings') {
			this.settings ??= new StudioLaunchpadSettingsTab(this.body, this.ctx.settingsServices, this.ctx.t);
		}
		this.settings?.setVisible(active === 'settings');
		this.git?.setVisible(active === 'git');
		this.folderSCM?.setVisible(active === 'git');
		this.editorSlot.hidden = !showEmpty && !(!!active && hasInput);
		this.empty.hidden = !showEmpty;
		if (showEmpty && this.empty.parentElement !== this.editorSlot) {
			this.editorSlot.append(this.empty);
		}
		if (showFiles && hasInput && this.filesResize.hidden) {
			const saved = this.ctx.storage.getNumber(filesWidthKey, StorageScope.PROFILE);
			if (saved === undefined) { this.filesPane.style.removeProperty(filesWidthProperty); }
			else { this.filesPane.style.setProperty(filesWidthProperty, saved + 'px'); }
		}
		this.filesResize.hidden = !showFiles || !hasInput;
		this.filesPane.classList.toggle('lp-tools-files-full', showFiles && !hasInput);
		this.updateFilesButton();
		this.syncFileBrowser(showFiles);
		for (const [id, entry] of this.parts) {
			const partVisible = !hidden && id === active && hasInput;
			if (entry.host.hidden !== !partVisible) {
				entry.host.hidden = !partVisible;
			}
			if (entry.visible !== partVisible) {
				entry.visible = partVisible;
				entry.part.setVisible(partVisible);
			}
		}
		if (!hidden) { this.resize(); }
		if (this.lastReportedOpen !== this.paneOpen) {
			this.lastReportedOpen = this.paneOpen;
			this.ctx.onDidChangeOpen?.(this.paneOpen);
		}
	}

	private resize(): void {
		if (this.anchor.hidden || !this.active) { return; }
		const entry = this.parts.get(this.active);
		if (!entry || entry.host.hidden) { return; }
		const { clientWidth, clientHeight } = this.editorSlot;
		if (!clientWidth || !clientHeight) { return; }
		if (entry.lastSize?.width === clientWidth && entry.lastSize.height === clientHeight) { return; }
		entry.lastSize = { width: clientWidth, height: clientHeight };
		entry.part.layout(clientWidth, clientHeight, 0, 0);
	}

	async open(accessor: ServicesAccessor, target: BotChatPreview): Promise<number | undefined> {
		if (target.kind === 'project') {
			const entry = this.ensurePart('project');
			await entry.part.whenReady;
			if (!this.visible || this._store.isDisposed) { return undefined; }
			this.paneOpen = true;
			this.tools.add('project');
			this.active = 'project';
			this.renderTabs();
			this.layout();
			const column = editorGroupToColumn(this.ctx.groups, entry.part.activeGroup);
			return column >= 0 ? column + 1 : undefined;
		}
		if (target.kind === 'browser') {
			if (!/^https?:\/\//i.test(target.url)) { return undefined; }
			return this.openBrowserTab(accessor, target.url);
		}
		const editors = tryGetService<IEditorService>(accessor, IEditorService);
		const entry = this.ensurePart('editor');
		await entry.part.whenReady;
		if (!this.visible || this._store.isDisposed) { return undefined; }
		this.paneOpen = true;
		this.tools.add('editor');
		this.active = 'editor';
		this.emptyEditor = false;
		const group = entry.part.activeGroup;
		if (target.kind === 'file') {
			const { uri, line, column, view } = target;
			if (!URI.isUri(uri) || (uri.scheme !== Schemas.file && uri.scheme !== Schemas.vscodeRemote)) { return undefined; }
			this.openingPart = 'editor';
			this.renderTabs();
			this.layout();
			const selection = line ? { startLineNumber: line, startColumn: column ?? 1 } : undefined;
			try {
				if (target.original) {
					if (!await editors?.openEditor({ original: { resource: target.original }, modified: { resource: uri }, options: { pinned: true } }, group)) {
						this.syncParts();
						return undefined;
					}
				} else if (!await editors?.openEditor({ resource: uri, options: { override: view, selection, pinned: true } }, group)) {
					this.syncParts();
					return undefined;
				}
			} finally {
				if (this.openingPart === 'editor') { this.openingPart = undefined; }
			}
		}
		if (this._store.isDisposed || !this.visible) { return undefined; }
		if (group.editors.length) { this.populated.add('editor'); }
		this.renderTabs();
		this.layout();
		// Webview panels (including Simple Browser) take one-based VS Code columns.
		return editorGroupToColumn(this.ctx.groups, group) + 1;
	}
}
