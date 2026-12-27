/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/titlebarpart.css';
import { localize, localize2 } from '../../../../nls.js';
import { MultiWindowParts, Part } from '../../part.js';
import { ITitleService } from '../../../services/title/browser/titleService.js';
import { getWCOTitlebarAreaRect, getZoomFactor, isWCOEnabled, onDidChangeFullscreen } from '../../../../base/browser/browser.js';
import { MenuBarVisibility, getTitleBarStyle, getMenuBarVisibility, hasCustomTitlebar, hasNativeTitlebar, DEFAULT_CUSTOM_TITLEBAR_HEIGHT, getWindowControlsStyle, WindowControlsStyle, TitlebarStyle, MenuSettings, hasNativeMenu, TitleBarSetting } from '../../../../platform/window/common/window.js';
import { IContextMenuService } from '../../../../platform/contextview/browser/contextView.js';
import { StandardMouseEvent } from '../../../../base/browser/mouseEvent.js';
import { IConfigurationService, IConfigurationChangeEvent } from '../../../../platform/configuration/common/configuration.js';
import { DisposableStore, IDisposable, MutableDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { IBrowserWorkbenchEnvironmentService } from '../../../services/environment/browser/environmentService.js';
import { IColorTheme, IThemeService } from '../../../../platform/theme/common/themeService.js';
import { getModernUIShellBackground, TITLE_BAR_ACTIVE_BACKGROUND, TITLE_BAR_ACTIVE_FOREGROUND, TITLE_BAR_INACTIVE_FOREGROUND, TITLE_BAR_INACTIVE_BACKGROUND, TITLE_BAR_BORDER, WORKBENCH_BACKGROUND } from '../../../common/theme.js';
import { isMacintosh, isWindows, isLinux, isWeb, isNative, platformLocale } from '../../../../base/common/platform.js';
import { Color } from '../../../../base/common/color.js';
import { EventType, EventHelper, Dimension, append, $, addDisposableListener, prepend, reset, getWindow, getWindowId, isAncestor, getActiveDocument, isHTMLElement, AnimationFrameScheduler } from '../../../../base/browser/dom.js';
import { CustomMenubarControl } from './menubarControl.js';
import { IInstantiationService, ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { RunOnceScheduler } from '../../../../base/common/async.js';
import { IStorageService, StorageScope } from '../../../../platform/storage/common/storage.js';
import { Parts, IWorkbenchLayoutService, ActivityBarPosition, LayoutSettings, EditorActionsLocation, EditorTabsMode, isCompactMenuInTitlebar } from '../../../services/layout/browser/layoutService.js';
import { createActionViewItem, fillInActionBarActions } from '../../../../platform/actions/browser/menuEntryActionViewItem.js';
import { Action2, IMenu, IMenuService, MenuId, registerAction2, SubmenuItemAction } from '../../../../platform/actions/common/actions.js';
import { IContextKey, IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { IHostService } from '../../../services/host/browser/host.js';
import { WindowTitle } from './windowTitle.js';
import { CommandCenterControl } from './commandCenterControl.js';
import { StudioTitleBarVisible, ToggleAuxiliaryBarAction, ToggleMaximizedAuxiliaryBar } from '../auxiliarybar/auxiliaryBarActions.js';
import { TogglePanelAction } from '../panel/panelActions.js';
import { StudioModeSwitcher, studioModeState } from '../studioMode.js';
import { Categories } from '../../../../platform/action/common/actionCommonCategories.js';
import { HiddenItemStrategy, MenuWorkbenchToolBar, WorkbenchToolBar } from '../../../../platform/actions/browser/toolbar.js';
import { IActionViewItemService } from '../../../../platform/actions/browser/actionViewItemService.js';
import { ACCOUNTS_ACTIVITY_ID, GLOBAL_ACTIVITY_ID } from '../../../common/activity.js';
import { AccountsActivityActionViewItem, isAccountsActionVisible, SimpleAccountActivityActionViewItem, SimpleGlobalActivityActionViewItem } from '../globalCompositeBar.js';
import { IProductService } from '../../../../platform/product/common/productService.js';
import { HoverPosition } from '../../../../base/browser/ui/hover/hoverWidget.js';
import { IEditorGroupsContainer, IEditorGroupsService } from '../../../services/editor/common/editorGroupsService.js';
import { ActionRunner, IAction, Separator } from '../../../../base/common/actions.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { ActionBar, ActionsOrientation, IActionViewItem, prepareActions } from '../../../../base/browser/ui/actionbar/actionbar.js';
import { EDITOR_CORE_NAVIGATION_COMMANDS } from '../editor/editorCommands.js';
import { AnchorAlignment, AnchorAxisAlignment } from '../../../../base/browser/ui/contextview/contextview.js';
import { EditorPane } from '../editor/editorPane.js';
import { IKeybindingService } from '../../../../platform/keybinding/common/keybinding.js';
import { ResolvedKeybinding } from '../../../../base/common/keybindings.js';
import { EditorCommandsContextActionRunner } from '../editor/editorTabsControl.js';
import { IEditorCommandsContext, IEditorPartOptionsChangeEvent, IToolbarActions } from '../../../common/editor.js';
import { CodeWindow, mainWindow } from '../../../../base/browser/window.js';
import { ACCOUNTS_ACTIVITY_TILE_ACTION, GLOBAL_ACTIVITY_TITLE_ACTION, TitleBarLeadingActionsGroup } from './titlebarActions.js';
import { IView } from '../../../../base/browser/ui/grid/grid.js';
import { createInstantHoverDelegate } from '../../../../base/browser/ui/hover/hoverDelegateFactory.js';
import { IBaseActionViewItemOptions } from '../../../../base/browser/ui/actionbar/actionViewItems.js';
import { IHoverDelegate } from '../../../../base/browser/ui/hover/hoverDelegate.js';
import { CommandsRegistry } from '../../../../platform/commands/common/commands.js';
import { safeIntl } from '../../../../base/common/date.js';
import { IsCompactTitleBarContext, TitleBarVisibleContext } from '../../../common/contextkeys.js';
import { ServiceCollection } from '../../../../platform/instantiation/common/serviceCollection.js';
import { WORKBENCH_MENU_MOTION_CLASS, workbenchMenuCloseAnimation } from '../../actions/menuMotion.js';
import { STEAMHARNESS_ICON_DATA_URI } from '../../../common/studioBranding.js';

export interface ITitleVariable {
	readonly name: string;
	readonly contextKey: string;
}

export interface ITitleProperties {
	isPure?: boolean;
	isAdmin?: boolean;
	prefix?: string;
}

export interface ITitlebarPart extends IDisposable {

	/**
	 * An event when the menubar visibility changes.
	 */
	readonly onMenubarVisibilityChange: Event<boolean>;

	/** Controls contributed to this title bar, even while the layout is hiding it. */
	readonly hasTitlebarContent?: boolean;
	readonly onDidChangeTitlebarContent?: Event<void>;

	/** Native control placeholders whose sizes can change independently of the workbench layout. */
	readonly windowControls?: { readonly left?: HTMLElement; readonly right?: HTMLElement };

	/**
	 * Update some environmental title properties.
	 */
	updateProperties(properties: ITitleProperties): void;

	/**
	 * Adds variables to be supported in the window title.
	 */
	registerVariables(variables: ITitleVariable[]): void;
}

export class BrowserTitleService extends MultiWindowParts<BrowserTitlebarPart> implements ITitleService {

	declare _serviceBrand: undefined;

	readonly mainPart: BrowserTitlebarPart;

	constructor(
		@IInstantiationService protected readonly instantiationService: IInstantiationService,
		@IStorageService storageService: IStorageService,
		@IThemeService themeService: IThemeService
	) {
		super('workbench.titleService', themeService, storageService);

		this.mainPart = this._register(this.createMainTitlebarPart());
		this.onMenubarVisibilityChange = this.mainPart.onMenubarVisibilityChange;
		this._register(this.registerPart(this.mainPart));

		this.registerActions();
		this.registerAPICommands();
	}

	protected createMainTitlebarPart(): BrowserTitlebarPart {
		return this.instantiationService.createInstance(MainBrowserTitlebarPart);
	}

	private registerActions(): void {

		// Focus action
		const that = this;
		this._register(registerAction2(class FocusTitleBar extends Action2 {

			constructor() {
				super({
					id: `workbench.action.focusTitleBar`,
					title: localize2('focusTitleBar', 'Focus Title Bar'),
					category: Categories.View,
					f1: true,
					precondition: TitleBarVisibleContext
				});
			}

			run(): void {
				that.getPartByDocument(getActiveDocument())?.focus();
			}
		}));
	}

	private registerAPICommands(): void {
		this._register(CommandsRegistry.registerCommand({
			id: 'registerWindowTitleVariable',
			handler: (accessor: ServicesAccessor, name: string, contextKey: string) => {
				this.registerVariables([{ name, contextKey }]);
			},
			metadata: {
				description: 'Registers a new title variable',
				args: [
					{ name: 'name', schema: { type: 'string' }, description: 'The name of the variable to register' },
					{ name: 'contextKey', schema: { type: 'string' }, description: 'The context key to use for the value of the variable' }
				]
			}
		}));
	}

	//#region Auxiliary Titlebar Parts

	createAuxiliaryTitlebarPart(container: HTMLElement, editorGroupsContainer: IEditorGroupsContainer, instantiationService: IInstantiationService): IAuxiliaryTitlebarPart {
		const titlebarPartContainer = $('.part.titlebar', { role: 'none' });
		titlebarPartContainer.style.position = 'relative';
		container.insertBefore(titlebarPartContainer, container.firstChild); // ensure we are first element

		const disposables = new DisposableStore();

		const titlebarPart = this.doCreateAuxiliaryTitlebarPart(titlebarPartContainer, editorGroupsContainer, instantiationService);
		disposables.add(this.registerPart(titlebarPart));

		disposables.add(Event.runAndSubscribe(titlebarPart.onDidChange, () => titlebarPartContainer.style.height = `${titlebarPart.height}px`));
		titlebarPart.create(titlebarPartContainer);

		if (this.properties) {
			titlebarPart.updateProperties(this.properties);
		}

		if (this.variables.size) {
			titlebarPart.registerVariables(Array.from(this.variables.values()));
		}

		Event.once(titlebarPart.onWillDispose)(() => disposables.dispose());

		return titlebarPart;
	}

	protected doCreateAuxiliaryTitlebarPart(container: HTMLElement, editorGroupsContainer: IEditorGroupsContainer, instantiationService: IInstantiationService): BrowserTitlebarPart & IAuxiliaryTitlebarPart {
		return instantiationService.createInstance(AuxiliaryBrowserTitlebarPart, container, editorGroupsContainer, this.mainPart);
	}

	//#endregion


	//#region Service Implementation

	readonly onMenubarVisibilityChange: Event<boolean>;
	get hasTitlebarContent(): boolean { return this.mainPart.hasTitlebarContent; }
	get windowControls() { return this.mainPart.windowControls; }
	get onDidChangeTitlebarContent(): Event<void> { return this.mainPart.onDidChangeTitlebarContent; }

	private properties: ITitleProperties | undefined = undefined;

	updateProperties(properties: ITitleProperties): void {
		this.properties = properties;

		for (const part of this.parts) {
			part.updateProperties(properties);
		}
	}

	private readonly variables = new Map<string, ITitleVariable>();

	registerVariables(variables: ITitleVariable[]): void {
		const newVariables: ITitleVariable[] = [];

		for (const variable of variables) {
			if (!this.variables.has(variable.name)) {
				this.variables.set(variable.name, variable);
				newVariables.push(variable);
			}
		}

		for (const part of this.parts) {
			part.registerVariables(newVariables);
		}
	}

	get windowTitle(): WindowTitle {
		return this.mainPart.windowTitle;
	}

	//#endregion
}

export class BrowserTitlebarPart extends Part implements ITitlebarPart {

	//#region IView

	readonly minimumWidth: number = 0;
	readonly maximumWidth: number = Number.POSITIVE_INFINITY;

	get minimumHeight(): number {
		const wcoEnabled = isWeb && isWCOEnabled();
		let value = this.isCommandCenterVisible || wcoEnabled ? DEFAULT_CUSTOM_TITLEBAR_HEIGHT : 30;
		if (this.hasStudioModeSwitcher) {
			value = Math.max(value, 52);
		}
		if (wcoEnabled) {
			value = Math.max(value, getWCOTitlebarAreaRect(getWindow(this.element))?.height ?? 0);
		}

		return value / (this.preventZoom ? getZoomFactor(getWindow(this.element)) : 1);
	}

	get maximumHeight(): number { return this.minimumHeight; }

	//#endregion

	//#region Events

	private _onMenubarVisibilityChange = this._register(new Emitter<boolean>());
	readonly onMenubarVisibilityChange = this._onMenubarVisibilityChange.event;

	private readonly _onDidChangeTitlebarContent = this._register(new Emitter<void>());
	readonly onDidChangeTitlebarContent = this._onDidChangeTitlebarContent.event;
	private hadTitlebarContent = false;
	private readonly reportTitlebarContentChange = this._register(new RunOnceScheduler(() => {
		const hasContent = this.hasTitlebarContent;
		if (hasContent !== this.hadTitlebarContent) {
			this.hadTitlebarContent = hasContent;
			this._onDidChangeTitlebarContent.fire();
		}
	}, 0));

	get hasTitlebarContent(): boolean {
		return (this.hasStudioModeSwitcher && studioModeState.state.available)
			|| [this.centerAdjacentToolBarElement, this.updateToolBarElement, this.actionToolBarElement]
				.some(element => element && !element.classList.contains('has-no-actions'));
	}

	private readonly _onWillDispose = this._register(new Emitter<void>());
	readonly onWillDispose = this._onWillDispose.event;

	//#endregion

	protected rootContainer!: HTMLElement;
	protected windowControlsContainer: HTMLElement | undefined;
	private secondaryWindowControls: HTMLElement | undefined;

	private controlsIn(parent: HTMLElement): HTMLElement | undefined {
		if (this.windowControlsContainer?.parentElement === parent) { return this.windowControlsContainer; }
		if (this.secondaryWindowControls?.parentElement === parent) { return this.secondaryWindowControls; }
		return undefined;
	}

	get windowControls() {
		return {
			left: this.controlsIn(this.leftContent),
			right: this.controlsIn(this.rightContent)
		};
	}

	protected dragRegion: HTMLElement | undefined;
	private title!: HTMLElement;

	private leftContent!: HTMLElement;
	private centerContent!: HTMLElement;
	private rightContent!: HTMLElement;

	protected readonly customMenubar = this._register(new MutableDisposable<CustomMenubarControl>());
	private readonly customMenubarDisposables = this._register(new DisposableStore());
	protected appIcon: HTMLElement | undefined;
	private appIconBadge: HTMLElement | undefined;
	protected menubar?: HTMLElement;
	private studioMenuHost?: HTMLElement;
	private installedCompactMenubar = false;
	private lastLayoutDimensions: Dimension | undefined;

	private actionToolBar!: WorkbenchToolBar;
	private readonly actionToolBarDisposable = this._register(new DisposableStore());
	private readonly editorActionsChangeDisposable = this._register(new DisposableStore());
	private actionToolBarElement!: HTMLElement;
	private readonly centerAdjacentToolBarDisposable = this._register(new DisposableStore());
	private centerAdjacentToolBarElement: HTMLElement | undefined;
	private readonly updateToolBarDisposable = this._register(new DisposableStore());
	private updateToolBarElement: HTMLElement | undefined;
	private titleBarToolBarOverflowScheduler!: AnimationFrameScheduler;
	private refreshActionToolBar: (() => void) | undefined;

	private globalToolbarMenu: IMenu | undefined;
	private layoutToolbarMenu: IMenu | undefined;

	private readonly globalToolbarMenuDisposables = this._register(new DisposableStore());
	private readonly editorToolbarMenuDisposables = this._register(new DisposableStore());
	private readonly layoutToolbarMenuDisposables = this._register(new DisposableStore());
	private readonly activityToolbarDisposables = this._register(new DisposableStore());

	private readonly hoverDelegate: IHoverDelegate;

	private readonly titleDisposables = this._register(new DisposableStore());
	private titleBarStyle: TitlebarStyle;
	private activeWindowId: number | undefined;

	private readonly isAuxiliary: boolean;
	private isCompact = false;
	private isStudioTitlebarNarrow = false;

	private readonly isCompactContextKey: IContextKey<boolean>;

	readonly windowTitle: WindowTitle;

	protected readonly instantiationService: IInstantiationService;

	constructor(
		id: string,
		private readonly targetWindow: CodeWindow,
		private readonly editorGroupsContainer: IEditorGroupsContainer,
		@IContextMenuService private readonly contextMenuService: IContextMenuService,
		@IConfigurationService protected readonly configurationService: IConfigurationService,
		@IBrowserWorkbenchEnvironmentService protected readonly environmentService: IBrowserWorkbenchEnvironmentService,
		@IInstantiationService private readonly workbenchInstantiationService: IInstantiationService,
		@IThemeService themeService: IThemeService,
		@IStorageService private readonly storageService: IStorageService,
		@IWorkbenchLayoutService layoutService: IWorkbenchLayoutService,
		@IContextKeyService protected readonly contextKeyService: IContextKeyService,
		@IHostService private readonly hostService: IHostService,
		@IEditorService editorService: IEditorService,
		@IMenuService private readonly menuService: IMenuService,
		@IKeybindingService private readonly keybindingService: IKeybindingService,
		@IActionViewItemService private readonly actionViewItemService: IActionViewItemService,
		@IProductService private readonly productService: IProductService
	) {
		super(id, { hasTitle: false }, themeService, storageService, layoutService);

		const scopedEditorService = editorService.createScoped(editorGroupsContainer, this._store);
		this.instantiationService = this._register(workbenchInstantiationService.createChild(new ServiceCollection(
			[IEditorService, scopedEditorService]
		)));

		this.isAuxiliary = targetWindow.vscodeWindowId !== mainWindow.vscodeWindowId;

		this.isCompactContextKey = IsCompactTitleBarContext.bindTo(this.contextKeyService);

		this.titleBarStyle = getTitleBarStyle(this.configurationService);

		this.windowTitle = this._register(this.instantiationService.createInstance(WindowTitle, targetWindow));

		this.hoverDelegate = this._register(createInstantHoverDelegate());

		this.registerListeners();
	}

	private registerListeners(): void {
		this._register(this.hostService.onDidChangeFocus(() => this.updateStyles()));
		this._register(this.hostService.onDidChangeActiveWindow(windowId => {
			this.activeWindowId = windowId;
			this.updateStyles();
		}));
		this._register(this.configurationService.onDidChangeConfiguration(e => this.onConfigurationChanged(e)));
		this._register(onDidChangeFullscreen(windowId => {
			if (windowId === mainWindow.vscodeWindowId) {
				this.updateMenubarInstallation();
			}
		}));
		this._register(this.editorGroupsContainer.onDidChangeEditorPartOptions(e => this.onEditorPartConfigurationChange(e)));
		this._register(studioModeState.onDidChangeMode(() => {
			if (!this.isAuxiliary && this.actionToolBar) {
				this.createActionToolBarMenus({ layoutActions: true });
				this._onDidChange.fire(undefined);
			}
		}));
	}

	private onEditorPartConfigurationChange({ oldPartOptions, newPartOptions }: IEditorPartOptionsChangeEvent): void {
		if (
			oldPartOptions.editorActionsLocation !== newPartOptions.editorActionsLocation ||
			oldPartOptions.showTabs !== newPartOptions.showTabs
		) {
			if (hasCustomTitlebar(this.configurationService, this.titleBarStyle) && this.actionToolBar) {
				this.createActionToolBar();
				this.createActionToolBarMenus({ editorActions: true });
				this._onDidChange.fire(undefined);
			}
		}
	}

	protected onConfigurationChanged(event: IConfigurationChangeEvent): void {
		if (event.affectsConfiguration(LayoutSettings.MODERN_UI)) {
			this.updateStyles();
		}

		// Custom menu bar (disabled if auxiliary)
		if (
			event.affectsConfiguration(MenuSettings.MenuBarVisibility) ||
			event.affectsConfiguration(LayoutSettings.ACTIVITY_BAR_LOCATION) ||
			event.affectsConfiguration(TitleBarSetting.CUSTOM_TITLE_BAR_VISIBILITY) ||
			event.affectsConfiguration(TitleBarSetting.TITLE_BAR_STYLE)
		) {
			this.updateMenubarInstallation();
		}

		// Actions
		if (hasCustomTitlebar(this.configurationService, this.titleBarStyle) && this.actionToolBar) {
			const affectsLayoutControl = event.affectsConfiguration(LayoutSettings.LAYOUT_ACTIONS);
			const affectsActivityControl = event.affectsConfiguration(LayoutSettings.ACTIVITY_BAR_LOCATION);

			if (affectsLayoutControl || affectsActivityControl) {
				this.createActionToolBarMenus({ layoutActions: affectsLayoutControl, activityActions: affectsActivityControl });

				this._onDidChange.fire(undefined);
			}
		}

		// Command Center
		if (event.affectsConfiguration(LayoutSettings.COMMAND_CENTER)) {
			this.recreateTitle();
		}
	}

	private recreateTitle(): void {
		this.createTitle();
		if (this.isStudioTitlebarNarrow) {
			this.refreshActionToolBar?.();
		}

		this._onDidChange.fire(undefined);
	}

	updateOptions(options: { compact: boolean }): void {
		const oldIsCompact = this.isCompact;
		this.isCompact = options.compact;

		this.isCompactContextKey.set(this.isCompact);

		if (oldIsCompact !== this.isCompact) {
			this.recreateTitle();
			this.createActionToolBarMenus(true);
		}
	}

	/**
	 * Whether this platform renders a custom (non-native) menu bar in the title bar.
	 */
	protected get supportsCustomMenubar(): boolean {
		return !isMacintosh || isWeb;
	}

	/**
	 * Installs, uninstalls or recreates the custom menu bar so that it matches the
	 * current configuration. The title bar owns the menu bar when it is not compact,
	 * and also when it is compact but the activity bar is at the top, bottom or hidden (see
	 * {@link isCompactMenuInTitlebar}). The compact mode of a menu bar is fixed at
	 * creation, so the control is recreated when it changes.
	 */
	private updateMenubarInstallation(): void {
		const canInstall = !this.isAuxiliary && !hasNativeMenu(this.configurationService, this.titleBarStyle) && this.supportsCustomMenubar;
		const wantCompact = this.useCompactMenubar;
		const wanted = canInstall && (this.currentMenubarVisibility !== 'compact' || wantCompact);

		if (wanted) {
			if (this.menubar && this.installedCompactMenubar !== wantCompact) {
				this.uninstallMenubar();
			}
			if (!this.menubar) {
				this.installMenubar();

				// Re-layout so the new menu bar is positioned without waiting for another layout pass
				if (this.lastLayoutDimensions) {
					this.layout(this.lastLayoutDimensions.width, this.lastLayoutDimensions.height);
				}
				this._onDidChange.fire(undefined);
			}
		} else if (this.menubar) {
			this.uninstallMenubar();
		}
	}

	private get useCompactMenubar(): boolean {
		return this.studioMenuHost ? this.currentMenubarVisibility === 'compact' : isCompactMenuInTitlebar(this.configurationService);
	}

	protected installMenubar(): void {
		if (this.menubar) {
			return; // If the menubar is already installed, skip
		}

		this.installedCompactMenubar = this.useCompactMenubar;

		const customMenubar = this.instantiationService.createInstance(CustomMenubarControl);
		this.customMenubar.value = customMenubar;

		const compactHost = this.currentMenubarVisibility === 'compact' ? this.studioMenuHost : undefined;
		this.menubar = append(compactHost ?? this.leftContent, $('div.menubar'));
		this.menubar.setAttribute('role', 'menubar');

		this.customMenubarDisposables.add(customMenubar.onVisibilityChange(e => this.onMenubarVisibilityChanged(e)));
		this.customMenubarDisposables.add(customMenubar.onFocusStateChange(focused => this.element.classList.toggle('menubar-focused', focused)));

		customMenubar.create(this.menubar);
	}

	private uninstallMenubar(): void {
		this.customMenubarDisposables.clear();
		this.customMenubar.clear();
		this.element.classList.remove('menubar-focused');

		this.menubar?.remove();
		this.menubar = undefined;

		// Relayout and notify listeners. When the menu bar is being recreated (compact
		// mode changed), this is transient: the new control reports its own visibility.
		this.onMenubarVisibilityChanged(false);
	}

	protected onMenubarVisibilityChanged(visible: boolean): void {
		if (isWeb || isWindows || isLinux) {
			if (this.lastLayoutDimensions) {
				this.layout(this.lastLayoutDimensions.width, this.lastLayoutDimensions.height);
			}

			this._onMenubarVisibilityChange.fire(visible);
		}
	}

	updateProperties(properties: ITitleProperties): void {
		this.windowTitle.updateProperties(properties);
	}

	registerVariables(variables: ITitleVariable[]): void {
		this.windowTitle.registerVariables(variables);
	}

	protected override createContentArea(parent: HTMLElement): HTMLElement {
		this.element = parent;
		this.rootContainer = append(parent, $('.titlebar-container'));
		this.rootContainer.classList.toggle('studio-auxiliary-titlebar', this.isAuxiliary);
		// Measure in the render phase so DOM reads do not force layout during startup.
		this.titleBarToolBarOverflowScheduler = this._register(new AnimationFrameScheduler(this.rootContainer, () => this.updateTitleBarToolBarOverflow()));

		this.leftContent = append(this.rootContainer, $('.titlebar-left'));
		this.centerContent = append(this.rootContainer, $('.titlebar-center'));
		this.rightContent = append(this.rootContainer, $('.titlebar-right'));
		// The project overview can belong to a Steam tool group outside the title bar's scoped editor service.
		const switcher = this.hasStudioModeSwitcher ? this._register(this.workbenchInstantiationService.createInstance(StudioModeSwitcher, this.leftContent, this.rightContent)) : undefined;
		if (switcher) {
			this.studioMenuHost = switcher.menuHost;
			append(this.leftContent, $('.studio-editor-strip-slot', { 'aria-hidden': 'true' }));
			const updateProject = () => switcher.setWorkspaceName(this.windowTitle.workspaceName);
			this._register(this.windowTitle.onDidChange(updateProject));
			updateProject();
			this._register(studioModeState.onDidChangeState(() => this.reportTitlebarContentChange.schedule()));
		}

		// App Icon (Windows, Linux)
		if ((isWindows || isLinux) && !hasNativeTitlebar(this.configurationService, this.titleBarStyle)) {
			this.appIcon = prepend(this.leftContent, $('a.window-appicon'));
			this.appIcon.style.backgroundImage = `url("${STEAMHARNESS_ICON_DATA_URI}")`;
		}

		// Draggable region that we can manipulate for #52522
		this.dragRegion = prepend(this.rootContainer, $('div.titlebar-drag-region'));

		// Menubar: install a custom menu bar depending on configuration
		this.updateMenubarInstallation();

		// Title
		this.title = append(this.centerContent, $('div.window-title'));
		this.createTitle();

		// Center-Adjacent Toolbar
		const showWorkbenchToolbars = this.hasWorkbenchTitlebarActions && hasCustomTitlebar(this.configurationService, this.titleBarStyle);
		if (showWorkbenchToolbars) {
			const centerAdjacentToolBarElement = append(this.rightContent, $('div.center-adjacent-toolbar-container'));
			this.centerAdjacentToolBarElement = centerAdjacentToolBarElement;
			const centerAdjacentToolBar = this.centerAdjacentToolBarDisposable.add(this.instantiationService.createInstance(MenuWorkbenchToolBar, centerAdjacentToolBarElement, MenuId.TitleBarAdjacentCenter, {
				contextMenu: MenuId.TitleBarContext,
				hiddenItemStrategy: HiddenItemStrategy.NoHide,
				toolbarOptions: {
					primaryGroup: () => true,
				},
				actionViewItemProvider: (action, options) => createActionViewItem(this.instantiationService, action, options),
				hoverDelegate: this.hoverDelegate
			}));

			// Re-evaluate fit when items change, see #303222.
			this.centerAdjacentToolBarDisposable.add(centerAdjacentToolBar.onDidChangeMenuItems(() => {
				if (this.isStudioTitlebarNarrow) {
					this.refreshActionToolBar?.();
				}
				this.reportTitlebarContentChange.schedule();
				this.titleBarToolBarOverflowScheduler.schedule();
			}));
		}

		// Update Toolbar (before the right-aligned toolbar actions)
		if (showWorkbenchToolbars) {
			const updateToolBarElement = append(this.rightContent, $('div.update-toolbar-container'));
			this.updateToolBarElement = updateToolBarElement;
			const updateToolBar = this.updateToolBarDisposable.add(this.instantiationService.createInstance(MenuWorkbenchToolBar, updateToolBarElement, MenuId.TitleBarUpdate, {
				contextMenu: MenuId.TitleBarContext,
				hiddenItemStrategy: HiddenItemStrategy.NoHide,
				toolbarOptions: {
					primaryGroup: () => true,
				},
				actionViewItemProvider: (action, options) => createActionViewItem(this.instantiationService, action, options),
				hoverDelegate: this.hoverDelegate
			}));

			this.updateToolBarDisposable.add(updateToolBar.onDidChangeMenuItems(() => {
				this.reportTitlebarContentChange.schedule();
				this.titleBarToolBarOverflowScheduler.schedule();
			}));
		}

		// Create Toolbar Actions
		if (showWorkbenchToolbars) {
			if (this.hasStudioModeSwitcher) {
				const visible = StudioTitleBarVisible.bindTo(this.contextKeyService);
				visible.set(true);
				this._register(this.onDidVisibilityChange(value => visible.set(value)));
				this._register(toDisposable(() => visible.reset()));
			}
			this.actionToolBarElement = append(this.rightContent, $('div.action-toolbar-container'));
			this.createActionToolBar();
			this.createActionToolBarMenus();
		}

		if (switcher) {
			this.createProjectAccount(switcher.accountDock);
		}

		// Window Controls Container
		if (!hasNativeTitlebar(this.configurationService, this.titleBarStyle)) {
			let primaryWindowControlsLocation = isMacintosh ? 'left' : 'right';
			if (isMacintosh && isNative) {

				// Check if the locale is RTL, macOS will move traffic lights in RTL locales
				// https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Intl/Locale/textInfo

				const localeInfo = safeIntl.Locale(platformLocale).value;
				const textInfo = (localeInfo as { textInfo?: unknown }).textInfo;
				if (textInfo && typeof textInfo === 'object' && 'direction' in textInfo && textInfo.direction === 'rtl') {
					primaryWindowControlsLocation = 'right';
				}
			}

			if (isMacintosh && isNative && primaryWindowControlsLocation === 'left') {
				// macOS native: controls are on the left and the container is not needed to make room
				// for something, except for web where a custom menu being supported). not putting the
				// container helps with allowing to move the window when clicking very close to the
				// window control buttons.
			} else if (getWindowControlsStyle(this.configurationService) === WindowControlsStyle.HIDDEN) {
				// Linux/Windows: controls are explicitly disabled
			} else {
				this.windowControlsContainer = append(primaryWindowControlsLocation === 'left' ? this.leftContent : this.rightContent, $('div.window-controls-container'));
				if (isWCOEnabled()) {
					this.windowControlsContainer.classList.add('wco-enabled');
					if (isWeb || isLinux) {
						this.secondaryWindowControls = append(primaryWindowControlsLocation === 'left' ? this.rightContent : this.leftContent, $('div.window-controls-container.wco-enabled'));
					}
				} else if (isWeb) {
					// Web: its possible to have control overlays on both sides, for example on macOS
					// with window controls on the left and PWA controls on the right.
					this.secondaryWindowControls = append(primaryWindowControlsLocation === 'left' ? this.rightContent : this.leftContent, $('div.window-controls-container'));
				}
			}
		}

		// Context menu over title bar: depending on the OS and the location of the click this will either be
		// the overall context menu for the entire title bar or a specific title context menu.
		// Windows / Linux: we only support the overall context menu on the title bar
		// macOS: we support both the overall context menu and the title context menu.
		//        in addition, we allow Cmd+click to bring up the title context menu.
		{
			this._register(addDisposableListener(this.rootContainer, EventType.CONTEXT_MENU, e => {
				EventHelper.stop(e);

				let targetMenu: MenuId;
				if (isMacintosh && isHTMLElement(e.target) && isAncestor(e.target, this.title)) {
					targetMenu = MenuId.TitleBarTitleContext;
				} else {
					targetMenu = MenuId.TitleBarContext;
				}

				this.onContextMenu(e, targetMenu);
			}));

			if (isMacintosh) {
				this._register(addDisposableListener(this.title, EventType.MOUSE_DOWN, e => {
					if (e.metaKey) {
						EventHelper.stop(e, true /* stop bubbling to prevent command center from opening */);

						this.onContextMenu(e, MenuId.TitleBarTitleContext);
					}
				}, true /* capture phase to prevent command center from opening */));
			}
		}

		this.updateStyles();

		return this.element;
	}

	private createTitle(): void {
		this.titleDisposables.clear();

		const isShowingTitleInNativeTitlebar = hasNativeTitlebar(this.configurationService, this.titleBarStyle);

		// Text Title
		if (!this.isCommandCenterVisible) {
			if (!isShowingTitleInNativeTitlebar) {
				this.title.textContent = this.windowTitle.value;
				this.titleDisposables.add(this.windowTitle.onDidChange(() => {
					this.title.textContent = this.windowTitle.value;
					if (this.lastLayoutDimensions) {
						this.updateLayout(this.lastLayoutDimensions); // layout menubar and other renderings in the titlebar
					}
				}));
			} else {
				reset(this.title);
			}
		}

		// Menu Title
		else {
			const commandCenter = this.instantiationService.createInstance(CommandCenterControl, this.windowTitle, this.hoverDelegate);
			reset(this.title, commandCenter.element);
			this.titleDisposables.add(commandCenter);
			this.titleDisposables.add(commandCenter.onDidChangeMenuItems(() => {
				if (this.isStudioTitlebarNarrow) {
					this.refreshActionToolBar?.();
				}
			}));
		}
	}

	private createProjectAccount(steamAccount: HTMLElement): void {
		// Keep one account item alive across toolbar rebuilds and the Steam sidebar swap.
		const host = $('.studio-project-account');
		const position = () => {
			const parent = studioModeState.steam ? steamAccount : this.rightContent;
			if (host.parentElement !== parent) {
				parent.insertBefore(host, this.controlsIn(parent) ?? null);
			}
		};
		position();
		this._register(studioModeState.onDidChangeMode(position));
		const bar = this._register(new ActionBar(host, {
			ariaLabel: ACCOUNTS_ACTIVITY_TILE_ACTION.label,
			actionViewItemProvider: (_, options) => this.workbenchInstantiationService.createInstance(
				SimpleAccountActivityActionViewItem,
				{ position: () => studioModeState.steam ? HoverPosition.ABOVE : HoverPosition.BELOW },
				{
					...options,
					pinned: true,
					contextMenuAlignmentOptions: () => studioModeState.steam
						? { anchorAlignment: AnchorAlignment.LEFT, anchorAxisAlignment: AnchorAxisAlignment.VERTICAL }
						: undefined,
				}
			)
		}));
		bar.push(ACCOUNTS_ACTIVITY_TILE_ACTION);
	}

	private actionViewItemProvider(action: IAction, options: IBaseActionViewItemOptions): IActionViewItem | undefined {

		// --- Custom view items registered via IActionViewItemService
		for (const menuId of [MenuId.TitleBar, MenuId.LayoutControlMenu]) {
			const customViewItem = this.actionViewItemService.lookUp(menuId, action.id);
			if (customViewItem) {
				const result = customViewItem(action, options, this.instantiationService, getWindowId(this.element ? getWindow(this.element) : mainWindow));
				if (result) {
					return result;
				}
			}
		}

		// --- Activity Actions
		if (!this.isAuxiliary) {
			if (action.id === GLOBAL_ACTIVITY_ID) {
				return this.instantiationService.createInstance(SimpleGlobalActivityActionViewItem, { position: () => HoverPosition.BELOW }, options);
			}
			if (action.id === ACCOUNTS_ACTIVITY_ID) {
				return this.instantiationService.createInstance(SimpleAccountActivityActionViewItem, { position: () => HoverPosition.BELOW }, options);
			}
		}

		// --- Editor Actions
		const activeEditorPane = this.editorGroupsContainer.activeGroup?.activeEditorPane;
		if (activeEditorPane && activeEditorPane instanceof EditorPane) {
			const result = activeEditorPane.getActionViewItem(action, options);

			if (result) {
				return result;
			}
		}

		// Check extensions
		return createActionViewItem(this.instantiationService, action, { ...options, menuAsChild: false });
	}

	private getKeybinding(action: IAction): ResolvedKeybinding | undefined {
		const editorPaneAwareContextKeyService = this.editorGroupsContainer.activeGroup?.activeEditorPane?.scopedContextKeyService ?? this.contextKeyService;

		return this.keybindingService.lookupKeybinding(action.id, editorPaneAwareContextKeyService);
	}

	private createActionToolBar(): void {

		// Creates the action tool bar. Depends on the configuration of the title bar menus
		// Requires to be recreated whenever editor actions enablement changes

		this.actionToolBarDisposable.clear();

		this.actionToolBar = this.actionToolBarDisposable.add(this.instantiationService.createInstance(WorkbenchToolBar, this.actionToolBarElement, {
			contextMenu: MenuId.TitleBarContext,
			orientation: ActionsOrientation.HORIZONTAL,
			ariaLabel: localize('ariaLabelTitleActions', "Title actions"),
			getKeyBinding: action => this.getKeybinding(action),
			overflowBehavior: { maxItems: 12, exempted: [ACCOUNTS_ACTIVITY_ID, GLOBAL_ACTIVITY_ID, ...EDITOR_CORE_NAVIGATION_COMMANDS] },
			anchorAlignmentProvider: () => AnchorAlignment.RIGHT,
			dropdownMenuClassName: WORKBENCH_MENU_MOTION_CLASS,
			dropdownMenuCloseAnimation: workbenchMenuCloseAnimation,
			telemetrySource: 'titlePart',
			highlightToggledItems: this.isAuxiliary, // Only show toggled state for auxiliary title bars
			actionViewItemProvider: (action, options) => this.actionViewItemProvider(action, options),
			hoverDelegate: this.hoverDelegate
		}));

		if (this.editorActionsEnabled) {
			this.actionToolBarDisposable.add(this.editorGroupsContainer.onDidChangeActiveGroup(() => this.createActionToolBarMenus({ editorActions: true })));
		}
	}

	private createActionToolBarMenus(update: true | { editorActions?: boolean; layoutActions?: boolean; globalActions?: boolean; activityActions?: boolean } = true): void {
		if (update === true) {
			update = { editorActions: true, layoutActions: true, globalActions: true, activityActions: true };
		}

		const updateToolBarActions = this.refreshActionToolBar = () => {
			const actions: IToolbarActions = { primary: [], secondary: [] };

			// --- Leading Global Actions (rendered before layout controls; opt-in via TitleBarLeadingActionsGroup).
			// Use a scratch bucket so non-leading actions don't leak into the shared `secondary` (overflow) list here;
			// they are added by the trailing global-actions pass below.
			if (this.globalToolbarMenu) {
				const leading: IToolbarActions = { primary: [], secondary: [] };
				fillInActionBarActions(
					this.globalToolbarMenu.getActions(),
					leading,
					actionGroup => actionGroup === TitleBarLeadingActionsGroup
				);
				actions.primary.push(...leading.primary);
				actions.primary.push(new Separator());
			}

			// --- Editor Actions
			this.editorActionsChangeDisposable.clear();
			if (this.editorActionsEnabled) {
				const activeGroup = this.editorGroupsContainer.activeGroup;
				if (activeGroup) {
					const editorActions = activeGroup.createEditorActions(this.editorActionsChangeDisposable, this.isAuxiliary && this.isCompact ? MenuId.CompactWindowEditorTitle : MenuId.EditorTitle);

					actions.primary.push(...editorActions.actions.primary);
					actions.secondary.push(...editorActions.actions.secondary);
					actions.primary.push(new Separator());

					this.editorActionsChangeDisposable.add(editorActions.onDidChange(() => updateToolBarActions()));
				}
			}

			// --- Layout Actions
			if (this.layoutToolbarMenu && this.hasStudioModeSwitcher) {
				// The primary sidebar already has its own control in the project caption.
				const layout = this.layoutToolbarMenu.getActions().flatMap(([, items]) => items);
				for (const id of [ToggleMaximizedAuxiliaryBar.ID, TogglePanelAction.ID, ToggleAuxiliaryBarAction.ID]) {
					const toggle = layout.find(action => action.id === id);
					if (toggle) { actions.primary.push(toggle); }
				}
			} else if (this.layoutToolbarMenu) {
				fillInActionBarActions(
					this.layoutToolbarMenu.getActions(),
					actions,
					group => group === 'navigation'
				);
			}

			// --- Global Actions (after layout so e.g. notification bell appears to the right of layout controls).
			// Filter out the leading group up front so it isn't duplicated into the overflow `secondary` bucket.
			if (this.globalToolbarMenu) {
				const trailingGroups = this.globalToolbarMenu.getActions().filter(([group]) => group !== TitleBarLeadingActionsGroup);
				fillInActionBarActions(
					trailingGroups,
					actions
				);
			}

			// --- Activity Actions (always at the end)
			if (this.activityActionsEnabled) {
				if (isAccountsActionVisible(this.storageService, this.productService)) {
					actions.primary.push(ACCOUNTS_ACTIVITY_TILE_ACTION);
				}

				actions.primary.push(GLOBAL_ACTIVITY_TITLE_ACTION);
			}

			if (this.isStudioTitlebarNarrow) {
				this.compactToolBarActions(actions);
			}

			const primary = prepareActions(actions.primary);
			const secondary = prepareActions(actions.secondary);
			this.actionToolBarElement.classList.toggle('has-no-actions', primary.length === 0 && secondary.length === 0);
			this.actionToolBar.setActions(primary, secondary);
			this.reportTitlebarContentChange.schedule();
		};

		// Create/Update the menus which should be in the title tool bar

		if (update.editorActions) {
			this.editorToolbarMenuDisposables.clear();

			// The editor toolbar menu is handled by the editor group so we do not need to manage it here.
			// However, depending on the active editor, we need to update the context and action runner of the toolbar menu.
			if (this.editorActionsEnabled && this.editorGroupsContainer.activeGroup?.activeEditor) {
				const context: IEditorCommandsContext = { groupId: this.editorGroupsContainer.activeGroup.id };

				this.actionToolBar.actionRunner = this.editorToolbarMenuDisposables.add(new EditorCommandsContextActionRunner(context));
				this.actionToolBar.context = context;
			} else {
				this.actionToolBar.actionRunner = this.editorToolbarMenuDisposables.add(new ActionRunner());
				this.actionToolBar.context = undefined;
			}
		}

		if (update.layoutActions) {
			this.layoutToolbarMenuDisposables.clear();

			if (this.layoutControlEnabled) {
				const context = this.hasStudioModeSwitcher
					? this.contextKeyService.createOverlay([['config.workbench.layoutControl.type', 'toggles']])
					: this.contextKeyService;
				this.layoutToolbarMenu = this.menuService.createMenu(MenuId.LayoutControlMenu, context);

				this.layoutToolbarMenuDisposables.add(this.layoutToolbarMenu);
				this.layoutToolbarMenuDisposables.add(this.layoutToolbarMenu.onDidChange(() => updateToolBarActions()));
			} else {
				this.layoutToolbarMenu = undefined;
			}
		}

		if (update.globalActions) {
			this.globalToolbarMenuDisposables.clear();

			if (this.globalActionsEnabled) {
				this.globalToolbarMenu = this.menuService.createMenu(MenuId.TitleBar, this.contextKeyService);

				this.globalToolbarMenuDisposables.add(this.globalToolbarMenu);
				this.globalToolbarMenuDisposables.add(this.globalToolbarMenu.onDidChange(() => updateToolBarActions()));
			} else {
				this.globalToolbarMenu = undefined;
			}
		}

		if (update.activityActions) {
			this.activityToolbarDisposables.clear();
			if (this.activityActionsEnabled) {
				this.activityToolbarDisposables.add(this.storageService.onDidChangeValue(StorageScope.PROFILE, AccountsActivityActionViewItem.ACCOUNTS_VISIBILITY_PREFERENCE_KEY, this._store)(() => updateToolBarActions()));
			}
		}

		updateToolBarActions();
	}

	private compactToolBarActions(actions: IToolbarActions): void {
		// Accounts and Manage need their original view items to open their own menus.
		const keep = this.isAuxiliary
			? new Set(['workbench.action.enableWindowAlwaysOnTop', 'workbench.action.disableWindowAlwaysOnTop'])
			: new Set([ToggleMaximizedAuxiliaryBar.ID, TogglePanelAction.ID, ToggleAuxiliaryBarAction.ID, ACCOUNTS_ACTIVITY_ID, GLOBAL_ACTIVITY_ID]);
		const primary = actions.primary.filter(action => keep.has(action.id));
		const layoutMenu = !this.isAuxiliary
			? actions.secondary.find(action => action instanceof SubmenuItemAction && action.item.submenu === MenuId.LayoutControlMenuSubmenu)
			: undefined;
		if (layoutMenu) {
			primary.push(layoutMenu);
		}

		const getMenuActions = (menu: MenuId) => this.menuService.getMenuActions(menu, this.contextKeyService).flatMap(([, entries]) => entries);
		const projectActions = getMenuActions(MenuId.TitleBarAdjacentCenter);
		const commandCenterActions = this.isCommandCenterVisible
			? getMenuActions(MenuId.CommandCenter).filter(action => !this.isAuxiliary || !(action instanceof SubmenuItemAction && action.item.submenu === MenuId.CommandCenterCenter))
			: [];
		const more = Separator.join(projectActions, commandCenterActions, prepareActions(actions.primary.filter(action => !keep.has(action.id))),
			prepareActions(actions.secondary.filter(action => action !== layoutMenu)));
		actions.primary.splice(0, actions.primary.length, ...primary);
		actions.secondary.splice(0, actions.secondary.length, ...more);
	}

	override updateStyles(): void {
		super.updateStyles();

		// Part container
		if (this.element) {
			const isWindowActive = this.activeWindowId === undefined ? this.targetWindow.document.hasFocus() : this.activeWindowId === this.targetWindow.vscodeWindowId;
			const isInactive = !this.hostService.hasFocus || !isWindowActive;
			if (isInactive) {
				this.element.classList.add('inactive');
			} else {
				this.element.classList.remove('inactive');
			}

			const makeOpaque = (color: Color, theme: IColorTheme) => {
				// LCD Rendering Support: the title bar part is a defining its own GPU layer.
				// To benefit from LCD font rendering, we must ensure that we always set an
				// opaque background color. As such, we compute an opaque color given we know
				// the background color is the workbench background.
				return color.isOpaque() ? color : color.makeOpaque(WORKBENCH_BACKGROUND(theme));
			};
			const titleBackground = this.getColor(isInactive ? TITLE_BAR_INACTIVE_BACKGROUND : TITLE_BAR_ACTIVE_BACKGROUND, makeOpaque) || this.getColor(TITLE_BAR_ACTIVE_BACKGROUND, makeOpaque) || '';
			const shellBackground = getModernUIShellBackground(this.theme, isInactive)?.toString() ?? '';
			this.element.style.backgroundColor = titleBackground;
			this.layoutService.getContainer(getWindow(this.element)).style.setProperty('--modern-ui-shell-background', shellBackground);

			if (this.appIconBadge) {
				this.appIconBadge.style.backgroundColor = titleBackground;
			}

			if (titleBackground && Color.fromHex(titleBackground).isLighter()) {
				this.element.classList.add('light');
			} else {
				this.element.classList.remove('light');
			}

			const titleForeground = this.getColor(isInactive ? TITLE_BAR_INACTIVE_FOREGROUND : TITLE_BAR_ACTIVE_FOREGROUND);
			this.element.style.color = titleForeground || '';

			const titleBorder = !this.isAuxiliary && this.configurationService.getValue<boolean>(LayoutSettings.MODERN_UI) === true ? undefined : this.getColor(TITLE_BAR_BORDER);
			this.element.style.borderBottom = titleBorder ? `1px solid ${titleBorder}` : '';
		}
	}

	protected onContextMenu(e: MouseEvent, menuId: MenuId): void {
		const event = new StandardMouseEvent(getWindow(this.element), e);

		// Show it
		this.contextMenuService.showContextMenu({
			getAnchor: () => event,
			menuId,
			contextKeyService: this.contextKeyService,
			domForShadowRoot: isMacintosh && isNative ? event.target : undefined
		});
	}

	protected get currentMenubarVisibility(): MenuBarVisibility {
		if (this.isAuxiliary) {
			return 'hidden';
		}

		return getMenuBarVisibility(this.configurationService);
	}

	private get layoutControlEnabled(): boolean {
		return (this.isAuxiliary || !studioModeState.steam) && this.configurationService.getValue<boolean>(LayoutSettings.LAYOUT_ACTIONS) !== false;
	}

	protected get isCommandCenterVisible() {
		return !this.isCompact && this.configurationService.getValue<boolean>(LayoutSettings.COMMAND_CENTER) !== false;
	}

	protected get hasWorkbenchTitlebarActions(): boolean { return true; }

	protected get hasStudioModeSwitcher(): boolean {
		return !this.isAuxiliary && !this.environmentService.options?.studioLaunchpad && hasCustomTitlebar(this.configurationService, this.titleBarStyle);
	}

	private get editorActionsEnabled(): boolean {
		return (this.editorGroupsContainer.partOptions.editorActionsLocation === EditorActionsLocation.TITLEBAR ||
			(
				this.editorGroupsContainer.partOptions.editorActionsLocation === EditorActionsLocation.DEFAULT &&
				this.editorGroupsContainer.partOptions.showTabs === EditorTabsMode.NONE
			));
	}

	private get activityActionsEnabled(): boolean {
		const activityBarPosition = this.configurationService.getValue<ActivityBarPosition>(LayoutSettings.ACTIVITY_BAR_LOCATION);
		return !this.hasStudioModeSwitcher && !this.isCompact && !this.isAuxiliary && (activityBarPosition === ActivityBarPosition.TOP || activityBarPosition === ActivityBarPosition.BOTTOM);
	}

	private get globalActionsEnabled(): boolean {
		return !this.isCompact;
	}

	get hasZoomableElements(): boolean {
		const hasMenubar = !(this.currentMenubarVisibility === 'hidden' || (this.currentMenubarVisibility === 'compact' && !isCompactMenuInTitlebar(this.configurationService)) || (!isWeb && isMacintosh));
		const hasCommandCenter = this.isCommandCenterVisible;
		const hasToolBarActions = this.globalActionsEnabled || this.layoutControlEnabled || this.editorActionsEnabled || this.activityActionsEnabled;
		return hasMenubar || hasCommandCenter || hasToolBarActions;
	}

	get preventZoom(): boolean {
		// Prevent zooming behavior if any of the following conditions are met:
		// 1. Shrinking below the window control size (zoom < 1)
		// 2. No custom items are present in the title bar

		return getZoomFactor(getWindow(this.element)) < 1 || !this.hasZoomableElements;
	}

	override layout(width: number, height: number): void {
		this.updateLayout(new Dimension(width, height));

		super.layoutContents(width, height);

		this.titleBarToolBarOverflowScheduler.schedule();
	}

	/**
	 * Hides optional title bar toolbars when showing them would push the trailing window controls off-screen (#303222).
	 */
	private updateTitleBarToolBarOverflow(): void {
		const centerAdjacentToolBarElement = this.centerAdjacentToolBarElement?.classList.contains('has-no-actions') ? undefined : this.centerAdjacentToolBarElement;
		const updateToolBarElement = this.updateToolBarElement?.classList.contains('has-no-actions') ? undefined : this.updateToolBarElement;
		const adjacentWasOverflowing = this.centerAdjacentToolBarElement?.classList.contains('overflowing');

		this.centerAdjacentToolBarElement?.classList.remove('overflowing');
		this.updateToolBarElement?.classList.remove('overflowing');

		if (this.rootContainer.scrollWidth > this.rootContainer.clientWidth) {
			centerAdjacentToolBarElement?.classList.add('overflowing');
			if (this.rootContainer.scrollWidth > this.rootContainer.clientWidth) {
				updateToolBarElement?.classList.add('overflowing');
			}
		}

		if (this.isStudioTitlebarNarrow && adjacentWasOverflowing !== this.centerAdjacentToolBarElement?.classList.contains('overflowing')) {
			this.refreshActionToolBar?.();
		}
	}

	private updateLayout(dimension: Dimension): void {
		this.lastLayoutDimensions = dimension;

		if (!hasCustomTitlebar(this.configurationService, this.titleBarStyle)) {
			return;
		}

		const zoomFactor = getZoomFactor(getWindow(this.element));
		const narrow = dimension.width <= 960;
		if (this.isStudioTitlebarNarrow !== narrow) {
			this.isStudioTitlebarNarrow = narrow;
			this.rootContainer.classList.toggle('studio-narrow-titlebar', narrow);
			if (!this.isAuxiliary) {
				this.layoutService.mainContainer.classList.toggle('studio-narrow-titlebar', narrow);
			}
			if (this.actionToolBar) {
				this.createActionToolBarMenus();
			}
		}

		this.element.style.setProperty('--zoom-factor', zoomFactor.toString());
		this.rootContainer.classList.toggle('counter-zoom', this.preventZoom);

		if (this.customMenubar.value) {
			const menubarDimension = new Dimension(0, dimension.height);
			this.customMenubar.value.layout(menubarDimension);
		}

		const hasCenter = (this.isAuxiliary || !narrow) && (this.isCommandCenterVisible || this.title.textContent !== '');
		this.rootContainer.classList.toggle('has-center', hasCenter);
	}

	focus(): void {
		if (this.customMenubar.value) {
			this.customMenubar.value.toggleFocus();
		} else {
			// eslint-disable-next-line eslint-js/no-restricted-syntax
			(this.element.querySelector('[tabindex]:not([tabindex="-1"])') as HTMLElement | null)?.focus();
		}
	}

	toJSON(): object {
		return {
			type: Parts.TITLEBAR_PART
		};
	}

	override dispose(): void {
		this._onWillDispose.fire();
		if (!this.isAuxiliary) {
			this.layoutService.mainContainer.classList.remove('studio-narrow-titlebar');
		}

		super.dispose();
	}
}

export class MainBrowserTitlebarPart extends BrowserTitlebarPart {

	constructor(
		@IContextMenuService contextMenuService: IContextMenuService,
		@IConfigurationService configurationService: IConfigurationService,
		@IBrowserWorkbenchEnvironmentService environmentService: IBrowserWorkbenchEnvironmentService,
		@IInstantiationService instantiationService: IInstantiationService,
		@IThemeService themeService: IThemeService,
		@IStorageService storageService: IStorageService,
		@IWorkbenchLayoutService layoutService: IWorkbenchLayoutService,
		@IContextKeyService contextKeyService: IContextKeyService,
		@IHostService hostService: IHostService,
		@IEditorGroupsService editorGroupService: IEditorGroupsService,
		@IEditorService editorService: IEditorService,
		@IMenuService menuService: IMenuService,
		@IKeybindingService keybindingService: IKeybindingService,
		@IActionViewItemService actionViewItemService: IActionViewItemService,
		@IProductService productService: IProductService,
	) {
		super(Parts.TITLEBAR_PART, mainWindow, editorGroupService.mainPart, contextMenuService, configurationService, environmentService, instantiationService, themeService, storageService, layoutService, contextKeyService, hostService, editorService, menuService, keybindingService, actionViewItemService, productService);
	}
}

export interface IAuxiliaryTitlebarPart extends ITitlebarPart, IView {
	readonly container: HTMLElement;
	readonly height: number;

	updateOptions(options: { compact: boolean }): void;
}

export class AuxiliaryBrowserTitlebarPart extends BrowserTitlebarPart implements IAuxiliaryTitlebarPart {

	private static COUNTER = 1;

	get height() { return this.minimumHeight; }

	constructor(
		readonly container: HTMLElement,
		editorGroupsContainer: IEditorGroupsContainer,
		private readonly mainTitlebar: BrowserTitlebarPart,
		@IContextMenuService contextMenuService: IContextMenuService,
		@IConfigurationService configurationService: IConfigurationService,
		@IBrowserWorkbenchEnvironmentService environmentService: IBrowserWorkbenchEnvironmentService,
		@IInstantiationService instantiationService: IInstantiationService,
		@IThemeService themeService: IThemeService,
		@IStorageService storageService: IStorageService,
		@IWorkbenchLayoutService layoutService: IWorkbenchLayoutService,
		@IContextKeyService contextKeyService: IContextKeyService,
		@IHostService hostService: IHostService,
		@IEditorGroupsService editorGroupService: IEditorGroupsService,
		@IEditorService editorService: IEditorService,
		@IMenuService menuService: IMenuService,
		@IKeybindingService keybindingService: IKeybindingService,
		@IActionViewItemService actionViewItemService: IActionViewItemService,
		@IProductService productService: IProductService,
	) {
		const id = AuxiliaryBrowserTitlebarPart.COUNTER++;
		super(`workbench.parts.auxiliaryTitle.${id}`, getWindow(container), editorGroupsContainer, contextMenuService, configurationService, environmentService, instantiationService, themeService, storageService, layoutService, contextKeyService, hostService, editorService, menuService, keybindingService, actionViewItemService, productService);
	}

	override get preventZoom(): boolean {

		// Prevent zooming behavior if any of the following conditions are met:
		// 1. Shrinking below the window control size (zoom < 1)
		// 2. No custom items are present in the main title bar
		// The auxiliary title bar never contains any zoomable items itself,
		// but we want to match the behavior of the main title bar.

		return getZoomFactor(getWindow(this.element)) < 1 || !this.mainTitlebar.hasZoomableElements;
	}
}
