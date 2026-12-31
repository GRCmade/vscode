/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { mainWindow } from '../../base/browser/window.js';
import { Disposable, toDisposable } from '../../base/common/lifecycle.js';
import { URI } from '../../base/common/uri.js';
import type { IInstantiationService, ServicesAccessor } from '../../platform/instantiation/common/instantiation.js';
import { FolderBrowser } from './studioFolderBrowser.js';
import { BotChatTools, type BotChatToolsContext, type BotChatToolsFolder, type LaunchpadToolId } from './studioLaunchpadBotChatTools.js';
import type { LaunchpadProject } from './studioLaunchpadCards.js';
import { element, type LaunchpadLabel } from './studioLaunchpadPicker.js';

/** The launchpad has no workspace folder or project extension host of its own. */
export class LaunchpadFolderFrame extends Disposable {
	private readonly surface = element('div', 'lp-chat-surface');
	private readonly browser: FolderBrowser;
	private tools?: BotChatTools;
	private mounted = false;
	get connected(): boolean { return this.mounted; }
	get ready(): Promise<void> { return this.browser.ready; }
	get dirty(): boolean { return !!this.tools?.dirty; }
	get toolsOpen(): boolean { return !!this.tools?.isOpen; }
	get folderGit() { return this.browser.git; }
	get git() { return this.folderGit?.status; }

	constructor(private readonly instantiation: IInstantiationService, private readonly area: HTMLElement, body: HTMLElement, project: LaunchpadProject, owner: string | null, t: LaunchpadLabel,
		private readonly createTools: (accessor: ServicesAccessor) => BotChatToolsContext, gitChanged: () => void) {
		super();
		body.prepend(this.surface);
		// The host reads file: URIs, but the Web file service needs the original vscode-remote: URI.
		const root = { uri: URI.parse(project.uri), name: project.name };
		this.browser = this._register(instantiation.createInstance(FolderBrowser, this.surface, root, {
			translate: t,
			stateKey: 'studio.launchpad.folderBrowser:' + JSON.stringify([owner, project.uri]),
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
			openGit: () => void this.openTool('git'),
			prepareGitDiff: () => this.toggleTools(true),
			openFile: async (uri, view, original) => {
				if (this.surface.inert || this._store.isDisposed) { return; }
				await instantiation.invokeFunction(accessor => this.ensureTools(accessor).open(accessor, { kind: 'file', uri, view, original }));
			},
		}));
		if (this.browser.git) {
			this._register(this.browser.git.onDidChange(() => {
				this.tools?.refreshGit();
				gitChanged();
			}));
		}
		const resize = new mainWindow.ResizeObserver(() => {
			if (this.surface.clientWidth && !this.surface.inert) { this.browser.layout(); }
		});
		resize.observe(this.surface);
		void this.ready.then(() => { this.mounted = true; });
		this._register(toDisposable(() => { resize.disconnect(); this.surface.remove(); }));
	}

	private ensureTools(accessor: ServicesAccessor): BotChatTools {
		if (!this.tools) {
			this.tools = this._register(new BotChatTools(this.area, { ...this.createTools(accessor), folderGit: this.browser.git }));
			this.tools.setVisible(!this.surface.inert);
		}
		return this.tools;
	}

	toggleTools(open?: boolean): void {
		if (this.surface.inert || this._store.isDisposed) { return; }
		const next = open ?? !this.toolsOpen;
		if (!next && !this.tools) { return; }
		this.instantiation.invokeFunction(accessor => this.ensureTools(accessor).setOpen(next));
	}

	openTool(id: LaunchpadToolId): Promise<void> {
		if (this.surface.inert || this._store.isDisposed) { return Promise.resolve(); }
		return this.instantiation.invokeFunction(accessor => this.ensureTools(accessor).openTool(id));
	}

	openFolder(folder: BotChatToolsFolder): Promise<void> {
		if (this.surface.inert || this._store.isDisposed) { return Promise.resolve(); }
		return this.instantiation.invokeFunction(accessor => this.ensureTools(accessor).openFolder(folder));
	}

	refreshTools(): void {
		this.tools?.refreshContext();
	}

	focusToolsClose(): void {
		this.tools?.focusCollapse();
	}

	setVisible(visible: boolean): void {
		this.surface.inert = !visible;
		this.browser.setVisible(visible);
		this.browser.git?.setVisible(visible);
		this.tools?.setVisible(visible);
		if (visible) { this.browser.layout(); }
	}

	flush(): Promise<boolean> { return Promise.resolve(!this.dirty); }
}
