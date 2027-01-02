/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/studioMode.css';
import { $, addDisposableListener, append, clearNode, getWindow } from '../../../base/browser/dom.js';
import { Emitter } from '../../../base/common/event.js';
import { Disposable, DisposableStore, toDisposable } from '../../../base/common/lifecycle.js';
import { CommandsRegistry, ICommandService } from '../../../platform/commands/common/commands.js';
import { INotificationService } from '../../../platform/notification/common/notification.js';
import { toAction } from '../../../base/common/actions.js';
import { IContextMenuService } from '../../../platform/contextview/browser/contextView.js';
import { getDefaultHoverDelegate } from '../../../base/browser/ui/hover/hoverDelegateFactory.js';
import { IHoverService } from '../../../platform/hover/browser/hover.js';
import { IWorkbenchLayoutService, Parts } from '../../services/layout/browser/layoutService.js';
import { onDidChangeFullscreen, onDidChangeZoomLevel } from '../../../base/browser/browser.js';
import { getIconRegistry } from '../../../platform/theme/common/iconRegistry.js';
import { StandardMouseEvent } from '../../../base/browser/mouseEvent.js';
import { IStudioReleaseProject } from '../../../platform/window/common/studioReleaseProject.js';
import type { IStudioProjectEntry } from '../../../platform/window/common/studioProjectWindow.js';
import { IStorageService, StorageScope } from '../../../platform/storage/common/storage.js';
import { studioBotIcon } from '../../common/studioProjectIcons.js';
import { studioLocaleStrings } from '../../services/localization/common/studioLocaleStrings.js';
import { icon as studioIcon } from '../studioUiElements.js';
import { IInstantiationService } from '../../../platform/instantiation/common/instantiation.js';
import { IEditorService } from '../../services/editor/common/editorService.js';
import { StudioStartInput } from './editor/studioStartInput.js';

/** Space reserved by the embedded project for the retained native workbench controls. */
export const studioWindowChrome = { active: false, projectUri: undefined as string | undefined, height: 52, railHeight: 0, footerHeight: 0, left: 0, right: 0, revision: 0 };
const projectMenuWidth = new Emitter<number | undefined>();
CommandsRegistry.registerCommand('studio.internalProjectMenuWidth', (_accessor, uri: string, width?: number) => {
	if (studioWindowChrome.active && uri === studioWindowChrome.projectUri && (width === undefined || Number.isInteger(width) && (width === 0 || (width >= 200 && width <= 320)))) {
		projectMenuWidth.fire(width);
	}
});
CommandsRegistry.registerCommand('studio.internalGetWindowChrome', () => ({ ...studioWindowChrome }));
CommandsRegistry.registerCommand('studio.internalIsReleaseWindow', () => !!studioModeState.state.releaseOnly);

export const studioSteamToolDefinitions = [
	{ id: 'editor', icon: 'code', editor: true },
	{ id: 'git', icon: 'source-control', view: 'workbench.scm' },
	{ id: 'settings', icon: 'settings-gear', command: 'studio.openSettings' },
	{ id: 'login', icon: 'sign-in', command: 'studio.openLogin' },
	{ id: 'assistant', icon: studioBotIcon, view: 'studio.developerAssistant' },
	{ id: 'trace', icon: 'history', view: 'studio.trace' },
	{ id: 'terminal', icon: 'terminal', view: 'terminal' },
	{ id: 'browser', icon: 'globe', command: 'simpleBrowser.show' },
	{ id: 'project', icon: 'folder-opened', command: 'studio.openProjectInTab' },
] as const;

// An account flow may still open a login editor, but it isn't a tool to launch.
const launcherTools = studioSteamToolDefinitions.filter(tool => tool.id !== 'login');

export interface StudioSteamTab { id: string; label: string; icon: string; dirty?: boolean }
const workspaceChange = new Emitter<void>();
const toolsHeightChange = new Emitter<void>();
export const studioSteamWorkspaceState = {
	headerHeight: 52,
	onDidChangeHeaderHeight: toolsHeightChange.event,
	setHeaderHeight(height: number): void {
		if (this.headerHeight !== height) {
			this.headerHeight = height;
			toolsHeightChange.fire();
		}
	},
	tabs: [] as StudioSteamTab[], active: undefined as string | undefined,
	instances: [] as StudioSteamTab[], activeInstance: undefined as string | undefined, tool: undefined as string | undefined,
	onDidChange: workspaceChange.event,
	update(tabs: StudioSteamTab[], active: string | undefined, instances: StudioSteamTab[] = [], activeInstance?: string, tool?: string): void {
		if (JSON.stringify([this.tabs, this.active, this.instances, this.activeInstance, this.tool]) === JSON.stringify([tabs, active, instances, activeInstance, tool])) { return; }
		this.tabs = tabs; this.active = active; this.instances = instances; this.activeInstance = activeInstance; this.tool = tool; workspaceChange.fire();
	},
};

export interface StudioModeState {
	kind?: 'folder' | 'project';
	releaseIssue?: { message: string; action?: string; installing?: boolean };
	platform?: boolean;
	project?: { name: string; avatarUrl: string; builtinAssistant?: boolean };
	releaseOnly?: boolean;
	available: boolean;
	projectUri?: string;
	ready?: boolean;
	labels: Record<string, string>;
}

export function isStudioSteamToolAvailable(id: string | undefined): boolean {
	if (id === 'info') { return false; } // Retired tool in an older workspace memento.
	if (id === 'git') { return !studioModeState.remoteWindow && studioModeState.state.kind === 'folder' && !studioModeState.state.releaseOnly && studioModeState.folderGit; }
	if (id === 'login' && !studioModeState.state.platform) { return false; }
	if (studioModeState.remoteWindow) { return id === 'settings' || id === 'login' || id === 'browser'; }
	if (studioModeState.state.releaseOnly && id === 'assistant') { return studioModeState.state.project?.builtinAssistant === true; }
	return !studioModeState.state.releaseOnly || id !== 'editor';
}

const stateChange = new Emitter<StudioModeState>();
const modeChange = new Emitter<void>();
export const studioModeStorageKeys = { mode: 'studio.workbenchMode', ideLayout: 'studio.ideLayout' } as const;
export const studioModeState = {
	remoteWindow: false,
	folderGit: false,
	setFolderGit(available: boolean): void {
		if (this.folderGit !== available) {
			this.folderGit = available;
			stateChange.fire(this.state);
		}
	},
	openedFromLibrary: false,
	startupEntry: undefined as IStudioProjectEntry | undefined,
	releaseProject: undefined as IStudioReleaseProject | undefined,
	state: { available: false, labels: {} } as StudioModeState,
	steam: false,
	busy: false,
	targetSteam: false,
	onDidChangeState: stateChange.event,
	onDidChangeMode: modeChange.event,
	setMode(steam: boolean, busy: boolean, targetSteam = steam): void {
		this.steam = steam;
		this.busy = busy;
		this.targetSteam = targetSteam;
		modeChange.fire();
	}
};

/** Only a locked Steam window leaves a persisted Steam mode without capturing an IDE layout. */
export function shouldRecoverStudioIdeVisibility(storage: IStorageService): boolean {
	return studioModeState.openedFromLibrary && !studioModeState.state.releaseOnly
		&& storage.get(studioModeStorageKeys.mode, StorageScope.WORKSPACE) === 'steam' && !storage.get(studioModeStorageKeys.ideLayout, StorageScope.WORKSPACE);
}

/** Establish the release shell before layout, title controls, or editor restoration. */
export function initializeStudioReleaseProject(project: IStudioReleaseProject | undefined, openedFromLibrary = false, startupEntry?: IStudioProjectEntry, remoteWindow = false): void {
	studioModeState.remoteWindow = remoteWindow;
	studioModeState.openedFromLibrary = openedFromLibrary;
	studioModeState.startupEntry = startupEntry;
	if (!project) { return; }
	studioModeState.releaseProject = project;
	studioModeState.state = { available: false, releaseOnly: true, projectUri: project.projectUri, project,
		labels: { loading: studioLocaleStrings.loadingProject, showTools: studioLocaleStrings.showTools, hideTools: studioLocaleStrings.hideTools } };
	studioWindowChrome.projectUri = project.projectUri;
	// The remote frame also needs a first layout when native title bars have no switcher.
	if (remoteWindow) { studioWindowChrome.active = true; }
	studioModeState.setMode(true, true, true);
}

CommandsRegistry.registerCommand('studio.internalUpdateModeState', (_accessor, state: StudioModeState) => {
	const release = studioModeState.releaseProject;
	if (release) {
		const primary = state.projectUri === release.projectUri;
		state = { ...state, kind: 'project', available: primary && state.available, ready: primary && state.ready, releaseOnly: true, projectUri: release.projectUri,
			project: primary && state.project ? state.project : release, labels: { ...studioModeState.state.labels, ...state.labels } };
	}
	studioModeState.state = state;
	stateChange.fire(state);
});

/** Title bar controls share the native window-control spacing and drag exclusion. */
export class StudioModeSwitcher extends Disposable {
	readonly menuHost: HTMLElement;
	readonly toolsDock: HTMLElement;
	readonly accountDock: HTMLElement;
	private workspaceName = '';
	private readonly updateCaption: () => void;

	setWorkspaceName(name: string): void {
		this.workspaceName = name;
		this.updateCaption();
	}

	constructor(left: HTMLElement, right: HTMLElement,
		@ICommandService private readonly commands: ICommandService,
		@INotificationService private readonly notifications: INotificationService,
		@IWorkbenchLayoutService layout: IWorkbenchLayoutService,
		@IHoverService hoverService: IHoverService,
		@IEditorService editors: IEditorService,
		@IInstantiationService instantiation: IInstantiationService,
	) {
		super();
		// Reserve title-bar space while the actual control stays in one live overlay.
		const slot = append(left, $('.studio-mode-slot', { 'aria-hidden': 'true' }));
		const dock = append(layout.mainContainer, $('.studio-steam-window-chrome'));
		layout.mainContainer.classList.add('studio-project-window');
		const caption = append(dock, $('.studio-project-caption'));
		this.menuHost = append(caption, $('.studio-project-menu'));
		const name = append(caption, $('button.studio-project-name', { type: 'button' }));
		const avatar = append(name, $<HTMLImageElement>('img.studio-project-avatar', { alt: '', draggable: 'false', referrerpolicy: 'no-referrer' }));
		const folder = append(name, studioIcon('folder'));
		const text = append(name, $('span.studio-project-label'));
		this._register(addDisposableListener(avatar, 'error', () => { avatar.hidden = true; folder.hidden = false; }));
		this._register(addDisposableListener(name, 'click', () => {
			if (studioModeState.busy || studioModeState.state.releaseOnly) { return; }
			const existing = editors.editors.find(editor => editor instanceof StudioStartInput);
			void editors.openEditor(existing ?? instantiation.createInstance(StudioStartInput), { pinned: true, revealIfOpened: true }).then(pane => {
				if (pane && pane.group.activeEditor === pane.input && !studioModeState.busy) { pane.group.focus(); }
			}, error => this.notifications.error(error));
		}));
		const sidebar = append(caption, $('button.studio-sidebar-toggle', { type: 'button', 'aria-label': studioLocaleStrings.sidebar }));
		const sidebarIcon = append(sidebar, studioIcon('layout-sidebar-left'));
		const element = append(dock, $('.studio-mode-switcher', { role: 'group' }));
		const ide = append(element, $('button.studio-mode-ide', { type: 'button' })) as HTMLButtonElement;
		const mode = append(element, $('button.studio-mode-toggle', { type: 'button' })) as HTMLButtonElement;
		ide.append(studioIcon('code'), $('span', undefined, 'IDE'));
		mode.append(studioIcon('play'), $('span', undefined, 'Steam'));
		const hover = (target: HTMLElement, value = '') => this._register(hoverService.setupManagedHover(getDefaultHoverDelegate('mouse'), target, value));
		const nameHover = hover(name);
		hover(sidebar, studioLocaleStrings.sidebar);
		const ideHover = hover(ide);
		this.updateCaption = () => {
			const title = studioModeState.state.project?.name || this.workspaceName || 'SteamHarness';
			const source = studioModeState.state.project?.avatarUrl;
			if (source && avatar.getAttribute('src') !== source) {
				folder.hidden = true;
				avatar.hidden = false;
				avatar.src = source;
			} else if (!source) {
				avatar.removeAttribute('src'); avatar.hidden = true; folder.hidden = false;
			}
			if (text.textContent !== title) {
				text.textContent = title;
				nameHover.update(`${title} · ${studioLocaleStrings.projectDetails}`);
			}
		};
		const identity = append(element, $('span.studio-release-project', { hidden: true }));
		const logo = append(identity, $('img.studio-release-project-logo', { alt: '' })) as HTMLImageElement;
		const details = append(identity, $('span.studio-release-project-details'));
		const projectName = append(details, $('span.studio-release-project-name'));
		const remote = append(details, $('span.studio-remote-execution', { hidden: true },
			studioIcon('remote'), $('span', undefined, studioLocaleStrings.remoteExecution)));
		const modeHover = hover(mode);
		const toggle = append(right, $('button.studio-steam-toggle-tools', { type: 'button', 'aria-controls': Parts.AUXILIARYBAR_PART })) as HTMLButtonElement;
		const toggleIcon = append(toggle, $('span.codicon', { 'aria-hidden': 'true' }));
		const toggleHover = this._register(hoverService.setupManagedHover(getDefaultHoverDelegate('mouse'), toggle, ''));
		const toolsDock = this.toolsDock = append(layout.mainContainer, $('.studio-steam-tools-chrome'));
		const accountDock = this.accountDock = append(layout.mainContainer, $('.studio-steam-account-chrome'));
		accountDock.hidden = true;
		const steamAccountFooterHeight = 52;
		const files = append(toolsDock, $('button.studio-steam-toggle-files', { type: 'button', 'aria-label': studioLocaleStrings.files }));
		append(files, studioIcon('files'));
		hover(files, studioLocaleStrings.files);
		const updateFiles = () => {
			files.hidden = !studioModeState.steam || studioSteamWorkspaceState.tool !== 'editor' || !isStudioSteamToolAvailable('editor') || !layout.isVisible(Parts.AUXILIARYBAR_PART);
			files.setAttribute('aria-pressed', String(layout.isVisible(Parts.SIDEBAR_PART)));
		};
		this._register(studioSteamWorkspaceState.onDidChange(updateFiles));
		this._register(addDisposableListener(files, 'click', () => {
			void this.commands.executeCommand('studio.internalToggleSteamFiles').catch(error => this.notifications.error(error));
		}));
		toolsDock.hidden = true;
		let lastChrome = '', timer: number | undefined, menuWidth: number | undefined;
		let observedSide: HTMLElement | undefined;
		let observedEditor: HTMLElement | undefined;
		let observedControls: HTMLElement | undefined;
		const layoutTools = () => {
			const title = toolsDock.parentElement !== layout.mainContainer ? toolsDock.parentElement : undefined;
			const controls = title ? toolsDock.querySelector<HTMLElement>('.window-controls-container') ?? undefined : undefined;
			if (observedControls !== controls) {
				if (observedControls) { observer.unobserve(observedControls); }
				if (controls) { observer.observe(controls); }
				observedControls = controls;
			}
			// The overlay keeps its physical width when the workbench is zoomed. Allow
			// room for the active tab, add, files, collapse and account actions beside it.
			const nativeWidth = controls?.offsetWidth ?? 0;
			const stacked = !!title && nativeWidth > 0 && title.clientWidth - nativeWidth < 232;
			toolsDock.style.setProperty('--studio-controls-width', `${nativeWidth}px`);
			const height = stacked ? 96 : 52;
			layout.mainContainer.classList.toggle('studio-stacked-tools', stacked);
			layout.mainContainer.style.setProperty('--studio-tools-header-height', `${height}px`);
			studioSteamWorkspaceState.setHeaderHeight(height);
		};
		const positionMode = (): number => {
			const active = studioModeState.steam;
			const folderChrome = active && studioModeState.state.kind === 'folder';
			dock.classList.toggle('studio-folder-chrome', folderChrome);
			const win = getWindow(dock);
			const side = !active && layout.isVisible(Parts.SIDEBAR_PART) ? layout.getContainer(win, Parts.SIDEBAR_PART) : undefined;
			const editor = active ? layout.getContainer(win, Parts.EDITOR_PART) : undefined;
			if (side !== observedSide) {
				sideChildren.disconnect();
				if (observedSide) { observer.unobserve(observedSide); }
				if (side) {
					observer.observe(side);
					// Moving the activity bar replaces the header without resizing the part.
					sideChildren.observe(side, { childList: true });
				}
				observedSide = side;
			}
			if (editor !== observedEditor) {
				if (observedEditor) { observer.unobserve(observedEditor); }
				if (editor) { observer.observe(editor); }
				observedEditor = editor;
			}
			const rail = side?.querySelector<HTMLElement>(':scope > .studio-project-header > .studio-rail-slot');
			const railRect = rail?.getBoundingClientRect();
			// Keep the controls outside the sidebar while the workbench fades and restores its parts.
			const expanded = !studioModeState.state.releaseOnly &&
				(active ? !!menuWidth : !studioModeState.busy && !!railRect?.width && railRect.height > 0);
			const controlsParent = !active && expanded && rail ? rail : dock;
			if (element.parentElement !== controlsParent) {
				const focused = dock.ownerDocument.activeElement;
				controlsParent.append(element);
				if (focused instanceof win.HTMLElement && element.contains(focused)) {
					focused.focus({ preventScroll: true });
				}
			}
			dock.classList.toggle('studio-rail-open', expanded);
			slot.classList.toggle('studio-rail-open', expanded);
			const joined = !!railRect && expanded && Math.abs(railRect.top - slot.getBoundingClientRect().bottom) <= 8;
			layout.mainContainer.classList.toggle('studio-joined-sidebar', joined);
			sidebar.hidden = active;
			sidebar.setAttribute('aria-expanded', String(layout.isVisible(Parts.SIDEBAR_PART)));
			sidebarIcon.className = `codicon codicon-layout-sidebar-left${layout.isVisible(Parts.SIDEBAR_PART) ? '' : '-off'}`;
			dock.classList.toggle('studio-mode-in-ide', !active);
			if (active) {
				dock.hidden = false;
				dock.style.left = dock.style.top = '0px';
				dock.style.height = `${expanded ? studioWindowChrome.railHeight : studioWindowChrome.height}px`;
				const rightInset = toolsDock.parentElement === layout.mainContainer ? toolsDock.offsetWidth : 0;
				const projectWidth = editor?.clientWidth || layout.mainContainer.clientWidth;
				// Always advertise the title-row inset, even while the menu owns the controls.
				// The frame can then collapse immediately without waiting for a round trip.
				const preferred = studioModeState.state.releaseOnly || menuWidth === undefined ? 244 : 340;
				// A narrow folder already shows its path below the title row, so the
				// window controls can use the whole row without covering a project title.
				const available = Math.max(0, projectWidth - rightInset - 8);
				const compactWidth = Math.min(preferred, available, folderChrome ? projectWidth : Math.floor(projectWidth * 0.55));
				dock.style.width = `${menuWidth ? Math.min(menuWidth - 1, available) : compactWidth}px`;
				const showAccount = !studioModeState.remoteWindow && !!menuWidth && !(editors?.activeEditor instanceof StudioStartInput);
				accountDock.hidden = !showAccount;
				if (showAccount) {
					accountDock.style.left = '0px';
					accountDock.style.bottom = '0px';
					accountDock.style.width = `${Math.min(menuWidth! - 1, projectWidth)}px`;
					accountDock.style.height = `${steamAccountFooterHeight}px`;
				}
				return compactWidth;
			} else {
				accountDock.hidden = true;
				const parent = layout.mainContainer.getBoundingClientRect();
				const bar = left.parentElement!;
				const scale = bar.getBoundingClientRect().width / bar.offsetWidth || 1;
				const inset = left.getBoundingClientRect().left - parent.left;
				slot.style.width = expanded && railRect ? `${Math.max(0, (railRect.right - parent.left - inset) / scale)}px` : '';
				const rect = slot.getBoundingClientRect();
				dock.hidden = !rect.width || !rect.height;
				if (dock.hidden) { return 0; }
				dock.style.left = `${rect.left - parent.left}px`;
				dock.style.top = `${rect.top - parent.top}px`;
				dock.style.width = `${rect.width}px`;
				dock.style.height = `${rect.height}px`;
				if (joined && side && railRect) {
					const frame = side.getBoundingClientRect();
					dock.style.setProperty('--studio-sidebar-left', `${frame.left - rect.left}px`);
					dock.style.setProperty('--studio-sidebar-width', `${frame.width}px`);
					dock.style.setProperty('--studio-rail-start', `${railRect.top - rect.top}px`);
				}
				return dock.offsetWidth;
			}
		};
		const publishChrome = () => {
			layoutTools();
			studioWindowChrome.railHeight = studioModeState.steam && !studioModeState.state.releaseOnly ? 108 : 0;
			studioWindowChrome.footerHeight = studioModeState.steam && !studioModeState.remoteWindow ? steamAccountFooterHeight : 0;
			studioWindowChrome.left = positionMode();
			studioWindowChrome.active = studioModeState.steam;
			studioWindowChrome.right = studioWindowChrome.active && toolsDock.parentElement === layout.mainContainer ? toolsDock.offsetWidth : 0;
			const { revision, ...geometry } = studioWindowChrome;
			const serialized = JSON.stringify(geometry);
			if (serialized !== lastChrome) {
				lastChrome = serialized;
				layout.mainContainer.style.setProperty('--studio-window-chrome-height', `${geometry.height}px`);
				layout.mainContainer.style.setProperty('--studio-window-chrome-left', `${geometry.left}px`);
				layout.mainContainer.style.setProperty('--studio-window-chrome-right', `${geometry.right}px`);
				studioWindowChrome.revision = revision + 1;
				void this.commands.executeCommand('studio.internalUpdateWindowChrome', { ...studioWindowChrome }).catch(() => undefined);
			}
		};
		const scheduleChrome = () => {
			getWindow(dock).clearTimeout(timer);
			timer = getWindow(dock).setTimeout(publishChrome, 0);
		};
		const observer = new (getWindow(dock).ResizeObserver)(scheduleChrome);
		const sideChildren = new (getWindow(dock).MutationObserver)(scheduleChrome);
		this._register(projectMenuWidth.event(width => {
			if (width !== menuWidth) { menuWidth = width; scheduleChrome(); }
		}));
		if (editors?.onDidActiveEditorChange) {
			this._register(editors.onDidActiveEditorChange(scheduleChrome));
		}
		observer.observe(dock); observer.observe(toolsDock); observer.observe(slot); observer.observe(left);
		this._register(toDisposable(() => {
			layout.mainContainer.classList.remove('studio-project-window', 'studio-stacked-tools', 'studio-joined-sidebar');
			layout.mainContainer.style.removeProperty('--studio-tools-header-height');
			observer.disconnect(); sideChildren.disconnect(); getWindow(dock).clearTimeout(timer);
			layout.mainContainer.style.removeProperty('--studio-window-chrome-height');
			layout.mainContainer.style.removeProperty('--studio-window-chrome-left');
			layout.mainContainer.style.removeProperty('--studio-window-chrome-right');
			element.remove();
			slot.remove(); dock.remove(); toolsDock.remove(); accountDock.remove();
		}));
		const update = () => {
			const { state, steam: active, busy, targetSteam } = studioModeState;
			updateFiles();
			if (!active) { menuWidth = undefined; }
			this.updateCaption();
			caption.hidden = ide.hidden = mode.hidden = state.releaseOnly === true;
			identity.hidden = !state.releaseOnly;
			element.classList.toggle('studio-release-caption', !!state.releaseOnly);
			projectName.textContent = state.project?.name ?? '';
			remote.hidden = !studioModeState.remoteWindow;
			identity.title = remote.hidden ? projectName.textContent : `${projectName.textContent} · ${studioLocaleStrings.remoteExecution}`;
			logo.hidden = !state.project?.avatarUrl;
			if (state.project?.avatarUrl) { if (logo.getAttribute('src') !== state.project.avatarUrl) logo.src = state.project.avatarUrl; }
			else { logo.removeAttribute('src'); }
			toolsDock.hidden = !active;
			const toolsParent = active ? toolsDock : right;
			if (toggle.parentElement !== toolsParent) { toolsParent.append(toggle); }
			const toolsVisible = layout.isVisible(Parts.AUXILIARYBAR_PART);
			const title = active && toolsVisible ? layout.getContainer(getWindow(dock), Parts.AUXILIARYBAR_PART)?.querySelector(':scope > .title') : undefined;
			const dockParent = title ?? layout.mainContainer;
			if (toolsDock.parentElement !== dockParent) { dockParent.append(toolsDock); }
			toolsDock.classList.toggle('tools-hidden', !toolsVisible);
			element.setAttribute('aria-label', state.releaseOnly ? identity.title : state.labels.mode ?? 'Workspace Mode');
			element.setAttribute('aria-busy', String(busy));
			element.classList.toggle('steam', active);
			const selectedSteam = busy ? targetSteam : active;
			const modeLabel = state.labels[state.available ? 'switchToSteam' : 'unavailable'] ?? 'Steam Mode';
			const ideLabel = state.labels.switchToIde ?? 'Switch to IDE Mode';
			ide.setAttribute('aria-label', ideLabel);
			ide.setAttribute('aria-pressed', String(!selectedSteam));
			ideHover.update(ideLabel);
			mode.setAttribute('aria-label', modeLabel);
			mode.setAttribute('aria-pressed', String(selectedSteam));
			modeHover.update(modeLabel);
			mode.disabled = !state.available && !active && !busy;
			const visible = layout.isVisible(Parts.AUXILIARYBAR_PART);
			toggle.hidden = !active;
			toggle.disabled = busy;
			toggle.setAttribute('aria-expanded', String(visible));
			const toggleLabel = visible ? state.labels.hideTools ?? 'Hide Tools' : state.labels.showTools ?? 'Show Tools';
			toggle.setAttribute('aria-label', toggleLabel);
			toggleHover.update(toggleLabel);
			toggleIcon.className = `codicon codicon-layout-sidebar-right${visible ? '' : '-off'}`;
			// Keep the hit area in sync as the controls move between the sidebar and the window edge.
			publishChrome();
		};
		for (const [button, command] of [[mode, 'studio.internalEnterSteamMode'], [ide, 'studio.internalEnterIdeMode'], [sidebar, 'workbench.action.toggleSidebarVisibility'], [toggle, 'workbench.action.toggleAuxiliaryBar']] as const) {
			this._register(addDisposableListener(button, 'click', () => {
				if (button.getAttribute('aria-pressed') === 'true') { return; }
				void this.commands.executeCommand(command).catch(error => this.notifications.error(error));
			}));
		}
		this._register(studioModeState.onDidChangeState(update));
		this._register(studioModeState.onDidChangeMode(update));
		this._register(layout.onDidChangePartVisibility(event => {
			if (event.partId === Parts.AUXILIARYBAR_PART || event.partId === Parts.SIDEBAR_PART) { update(); }
			else { scheduleChrome(); }
		}));
		this._register(layout.onDidLayoutMainContainer(scheduleChrome));
		this._register(layout.onDidChangePanelPosition(scheduleChrome));
		this._register(layout.onDidChangePanelAlignment(scheduleChrome));
		this._register(onDidChangeFullscreen(scheduleChrome));
		this._register(onDidChangeZoomLevel(scheduleChrome));
		update();
	}
}

/** Keep project startup visible while asynchronous preparation is pending. */
export class StudioModeLoading extends Disposable {
	private readonly element: HTMLElement;
	private readonly label: HTMLElement;
	private readonly indicator: HTMLElement;
	private readonly action: HTMLButtonElement;

	constructor(private readonly parent: HTMLElement, private readonly editor: HTMLElement | undefined, recover: () => void) {
		super();
		this.element = append(parent, $('.studio-mode-loading', { role: 'status', 'aria-live': 'polite' }));
		this.element.hidden = true;
		append(this.element, $('.studio-mode-loading-drag', { 'aria-hidden': 'true' }));
		this.indicator = append(this.element, $('span.studio-mode-loading-spinner', { 'aria-hidden': 'true' }));
		this.label = append(this.element, $('span.studio-mode-loading-label'));
		this.action = append(this.element, $<HTMLButtonElement>('button.studio-release-recovery', { type: 'button' }));
		this.action.hidden = true;
		this._register(addDisposableListener(this.action, 'click', recover));
		const observer = new (getWindow(parent).ResizeObserver)(() => this.layout());
		this._register(toDisposable(() => { observer.disconnect(); this.element.remove(); }));
		observer.observe(parent);
		if (editor) { observer.observe(editor); }
	}

	show(issue?: StudioModeState['releaseIssue']): void {
		this.indicator.className = issue && !issue.installing ? 'codicon codicon-info' : 'studio-mode-loading-spinner';
		this.label.textContent = issue?.message ?? studioModeState.state.labels.loading ?? 'Loading project...';
		this.action.textContent = issue?.action ?? '';
		this.action.hidden = !issue?.action;
		this.element.hidden = false;
		this.layout();
		const frame = getWindow(this.element).requestAnimationFrame(() => this.layout());
		this._register(toDisposable(() => getWindow(this.element).cancelAnimationFrame(frame)));
	}

	hide(): void { this.element.hidden = true; }

	layout(): void {
		if (this.element.hidden || !this.editor) { return; }
		const parent = this.parent.getBoundingClientRect();
		const editor = this.editor.getBoundingClientRect();
		const top = Math.max(editor.top - parent.top - this.parent.clientTop, studioWindowChrome.height);
		const bottom = Math.min(parent.top + parent.height, editor.bottom) - parent.top - this.parent.clientTop;
		Object.assign(this.element.style, {
			left: `${Math.max(0, editor.left - parent.left - this.parent.clientLeft)}px`, top: `${top}px`,
			width: `${Math.max(0, editor.width)}px`, height: `${Math.max(0, bottom - top)}px`,
		});
	}
}

/** One tab strip for retained project tools and native editors in the Steam workspace. */
export class StudioSteamTabs extends Disposable {
	private readonly element: HTMLElement;
	private readonly list: HTMLElement;
	private readonly add: HTMLButtonElement;
	private readonly tabListeners = this._register(new DisposableStore());

	constructor(parent: HTMLElement,
		@ICommandService private readonly commands: ICommandService,
		@INotificationService private readonly notifications: INotificationService,
		@IContextMenuService private readonly contextMenu: IContextMenuService,
	) {
		super();
		this.element = append(parent, $('.studio-steam-tabs'));
		this.list = append(this.element, $('.studio-steam-tab-list', { role: 'tablist' }));
		this.add = append(this.element, $('button.studio-steam-add-tab.codicon.codicon-add-compact', { type: 'button', 'aria-haspopup': 'menu' })) as HTMLButtonElement;
		this._register(addDisposableListener(this.add, 'click', () => this.contextMenu.showContextMenu({
			getAnchor: () => this.add,
			getActions: () => launcherTools.filter(tool => isStudioSteamToolAvailable(tool.id)).map(tool => toAction({
				id: tool.id, label: studioModeState.state.labels[tool.id] ?? tool.id,
				class: `codicon codicon-${tool.icon}`,
				checked: !('command' in tool) ? studioSteamWorkspaceState.tabs.some(tab => tab.id === tool.id) : undefined,
				run: () => this.run('studio.internalOpenSteamTool', tool.id),
			})),
		})));
		this._register(addDisposableListener(this.element, 'contextmenu', event => {
			event.preventDefault(); event.stopPropagation();
			const id = (event.target as HTMLElement).closest<HTMLElement>('[data-tab]')?.dataset.tab ?? studioSteamWorkspaceState.active;
			if (!id) { return; }
			const labels = studioModeState.state.labels;
			this.contextMenu.showContextMenu({
				getAnchor: () => new StandardMouseEvent(getWindow(this.element), event),
				getActions: () => [
					toAction({ id: 'studio.closeTool', label: labels.close ?? 'Close', run: () => this.run('studio.internalCloseSteamTab', id) }),
					toAction({ id: 'studio.closeOtherTools', label: labels.closeOthers ?? 'Close Others', enabled: studioSteamWorkspaceState.tabs.length > 1,
						run: () => this.run('studio.internalCloseOtherSteamTabs', id) }),
					toAction({ id: 'studio.closeAllTools', label: labels.closeAll ?? 'Close All', run: () => this.run('studio.internalCloseAllSteamTabs', id) }),
				],
			});
		}));
		this._register(studioSteamWorkspaceState.onDidChange(() => this.render()));
		this._register(studioModeState.onDidChangeState(() => this.render()));
		this.render();
	}

	private async run(command: string, id?: string, focusTab: boolean | HTMLElement = false): Promise<void> {
		try { await this.commands.executeCommand(command, id); } catch (error) { this.notifications.error(error); }
		if (focusTab) {
			const list = typeof focusTab === 'boolean' ? this.list : focusTab;
			(list.querySelector<HTMLButtonElement>('.active button[role=tab]') ?? this.add).focus();
		}
	}

	private render(): void {
		this.tabListeners.clear();
		const { tabs, active } = studioSteamWorkspaceState;
		const labels = studioModeState.state.labels;
		this.list.setAttribute('aria-label', labels.workspace ?? 'Tool Workspace');
		this.add.title = labels.addTool ?? 'Open Tool'; this.add.setAttribute('aria-label', this.add.title);
		this.renderTabs(this.list, tabs, active);
	}

	private renderTabs(list: HTMLElement, tabs: StudioSteamTab[], active: string | undefined): void {
		const focused = list.contains(getWindow(list).document.activeElement)
			? (getWindow(list).document.activeElement as HTMLElement).closest<HTMLElement>('[data-tab]')?.dataset.tab : undefined;
		clearNode(list);
		const labels = studioModeState.state.labels;
		const selectCommand = 'studio.internalSelectSteamTab';
		const closeCommand = 'studio.internalCloseSteamTab';
		for (const [index, tab] of tabs.entries()) {
			const item = append(list, $('.studio-steam-tab', { 'data-tab': tab.id, 'data-icon': tab.icon }));
			item.classList.toggle('active', tab.id === active); item.classList.toggle('dirty', !!tab.dirty);
			const button = append(item, $('button.studio-steam-tab-select', { type: 'button', role: 'tab', 'aria-label': tab.label, 'aria-selected': String(tab.id === active), title: tab.label })) as HTMLButtonElement;
			button.tabIndex = tab.id === (active ?? tabs[0]?.id) ? 0 : -1;
			const icon = getIconRegistry().getIcon(`${tab.icon}-compact`)?.id ?? tab.icon;
			append(button, studioIcon(icon));
			append(button, $('span.studio-steam-tab-label', undefined, tab.label));
			const closeLabel = (labels.closeTab ?? 'Close {0}').replace('{0}', tab.label);
			const close = append(item, $('button.studio-steam-tab-close.codicon.codicon-close-compact', { type: 'button', 'aria-label': closeLabel, title: closeLabel })) as HTMLButtonElement;
			this.tabListeners.add(addDisposableListener(button, 'click', () => { void this.run(selectCommand, tab.id); }));
			this.tabListeners.add(addDisposableListener(close, 'click', () => { void this.run(closeCommand, tab.id); }));
			this.tabListeners.add(addDisposableListener(item, 'auxclick', event => {
				if (event.button === 1) { event.preventDefault(); void this.run(closeCommand, tab.id); }
			}));
			this.tabListeners.add(addDisposableListener(button, 'keydown', event => {
				if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) { return; }
				let next: number | undefined;
				if (event.key === 'ArrowRight') { next = (index + 1) % tabs.length; }
				else if (event.key === 'ArrowLeft') { next = (index + tabs.length - 1) % tabs.length; }
				else if (event.key === 'Home') { next = 0; } else if (event.key === 'End') { next = tabs.length - 1; }
				else if (event.key === 'Delete') { event.preventDefault(); void this.run(closeCommand, tab.id, list); }
				if (next !== undefined) { event.preventDefault(); void this.run(selectCommand, tabs[next].id, list); }
			}));
			if (tab.id === focused) { button.focus(); }
		}
		list.querySelector('.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
	}
}

/** Native tool launcher; opening a card reveals the existing retained project view. */
export class StudioSteamTools extends Disposable {
	readonly element: HTMLElement;
	private readonly buttons = this._register(new DisposableStore());

	constructor(parent: HTMLElement,
		@ICommandService private readonly commands: ICommandService,
		@INotificationService private readonly notifications: INotificationService
	) {
		super();
		this.element = append(parent, $('.studio-steam-tools'));
		this._register(studioModeState.onDidChangeState(() => this.render()));
		this.render();
	}

	private render(): void {
		this.buttons.clear();
		clearNode(this.element);
		const labels = studioModeState.state.labels;
		const content = append(this.element, $('.studio-steam-tools-content'));
		append(content, $('span.studio-steam-tools-emblem.codicon.codicon-tools', { 'aria-hidden': 'true' }));
		append(content, $('h2', undefined, labels.tools ?? 'Open Tools'));
		append(content, $('p', undefined, labels.toolsHint ?? ''));
		const grid = append(content, $('.studio-steam-tools-grid'));
		for (const { id, icon } of launcherTools.filter(tool => isStudioSteamToolAvailable(tool.id))) {
			const button = append(grid, $('button.studio-steam-tool', { type: 'button', 'data-tool': id, title: labels[`${id}Hint`] ?? '' }));
			append(button, studioIcon(icon));
			append(button, $('span.studio-steam-tool-label', undefined, labels[id] ?? id));
			append(button, $('span.studio-steam-tool-hint', undefined, labels[`${id}Hint`] ?? ''));
			this.buttons.add(addDisposableListener(button, 'click', () => {
				void this.commands.executeCommand('studio.internalOpenSteamTool', id).catch(error => this.notifications.error(error));
			}));
		}
	}
}
