/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/studioLaunchpadHome.css';
import { isHTMLElement } from '../../base/browser/dom.js';
import { IntervalTimer } from '../../base/common/async.js';
import { Disposable, DisposableStore, MutableDisposable, toDisposable } from '../../base/common/lifecycle.js';
import type { ICommandService } from '../../platform/commands/common/commands.js';
import { STEAMHARNESS_ICON_DATA_URI } from '../common/studioBranding.js';
import { studioBotIcon } from '../common/studioProjectIcons.js';
import { loadingStatus, setActionLoading } from './studioLoading.js';
import { projectMark, type LaunchpadProject } from './studioLaunchpadCards.js';
import type { LaunchpadMenuAccount } from './studioLaunchpadProfile.js';
import { storeUpgradeControl } from './studioProjectDetails.js';
import { button, element, icon, picture, type StudioLabel } from './studioUiElements.js';

export class LaunchpadHome {
	readonly element = element('div', 'lp-home lp-scroll');
	private readonly ask: HTMLButtonElement;
	private readonly folder: HTMLButtonElement;
	private readonly gift = element('section', 'lp-home-gift');
	private readonly giftTitle = element('h2');
	private readonly giftDescription = element('p');
	private readonly claim: HTMLButtonElement;
	private offer: LaunchpadMenuAccount['welcomePack'];

	constructor(private readonly t: StudioLabel, ask: () => void, openFolder: () => void, store: () => void, workbench: () => void,
		claim: (scope: string, revision: number) => void) {
		const content = element('div', 'lp-home-content');
		const title = element('h1', '', t('Welcome to ', '欢迎使用 '));
		title.append(element('span', '', 'SteamHarness Studio'));
		const header = element('header');
		header.append(picture(STEAMHARNESS_ICON_DATA_URI), title);
		content.append(header);
		const giftIcon = element('div', 'lp-home-icon');
		giftIcon.append(icon('gift'));
		const giftCopy = element('div', 'lp-home-copy');
		this.giftDescription.id = 'lp-home-gift-description';
		giftCopy.append(this.giftTitle, this.giftDescription);
		this.claim = button('', '', () => {
			if (this.offer && !this.offer.busy) { claim(this.offer.scope, this.offer.revision); }
		}, 'lp-primary');
		this.claim.setAttribute('aria-describedby', this.giftDescription.id);
		this.gift.append(giftIcon, giftCopy, this.claim);
		this.gift.hidden = true;
		content.append(this.gift);

		const row = (id: string, glyph: string, heading: string, text: string, label: string, run: () => void) => {
			const item = element('section', 'lp-home-' + id);
			const mark = element('div', 'lp-home-icon');
			mark.append(icon(glyph));
			const copy = element('div', 'lp-home-copy');
			const description = element('p', '', text);
			description.id = 'lp-home-' + id + '-description';
			copy.append(element('h2', '', heading), description);
			const action = button(label, '', run, id === 'assistant' ? 'lp-primary' : 'lp-outline');
			action.setAttribute('aria-describedby', description.id);
			item.append(mark, copy, action);
			content.append(item);
			return action;
		};
		this.ask = row('assistant', studioBotIcon, t('Hi, I’m steamharness assistant', '你好，我是 steamharness 助手'),
			t('I’m your AI assistant. Ask me anything, like “How can I turn meeting notes into a to-do list?”',
				'我是你的 AI 助手。有问题直接问我，比如「怎么把会议记录整理成待办清单？」'),
			t('Start chatting', '开始对话'), ask);
		this.folder = row('folder', 'folder-opened', t('Bring in your work files', '导入常用的工作文件夹'),
			t('Choose a folder you use every day. Try opening it with a Bot to organize files or summarize documents.',
				'导入后，推荐用 Bot 打开文件夹，帮你整理资料、总结文档。'),
			t('Import folder', '导入文件夹'), openFolder);
		row('store', 'extensions', t('Explore the Store', '探索商店'),
			t('Find AI assistants, Kanban boards for your team and workflows for recurring tasks.',
				'寻找适合你的 AI 助手，用看板（Kanban）跟进任务，用工作流处理重复工作。'),
			t('Browse Store', '逛逛商店'), store);
		const skip = button(t('Go to Workbench', '进入工作台'), '', workbench, 'lp-home-workbench');
		skip.append(icon('arrow-right'));
		content.append(skip);
		this.element.append(content);
		this.update(false, true, false);
	}

	update(available: boolean, preparing: boolean, canImport: boolean, offer?: LaunchpadMenuAccount['welcomePack']): void {
		this.offer = offer;
		this.gift.hidden = !offer;
		if (offer) {
			this.giftTitle.textContent = offer.title;
			this.giftDescription.textContent = offer.description;
			this.claim.textContent = offer.action;
			this.claim.disabled = offer.busy;
			setActionLoading(this.claim, offer.busy);
		}
		const label = available ? this.t('Start chatting', '开始对话')
			: preparing ? this.t('Getting ready…', '准备中…') : this.t('Unavailable', '暂不可用');
		if (this.ask.textContent !== label) { this.ask.textContent = label; }
		this.ask.disabled = !available;
		setActionLoading(this.ask, !available && preparing);
		setActionLoading(this.folder, !canImport);
		this.folder.disabled = !canImport;
	}
}

export function newTaskLabel(kind: string | undefined, t: StudioLabel): string | undefined {
	if (kind === 'bot') { return t('New conversation', '新对话'); }
	if (kind === 'workflow') { return t('New run', '新建运行'); }
	return undefined;
}

export interface WorkbenchHomeItem {
	key: string;
	project: LaunchpadProject;
	detail: string;
	pinnedAt?: number;
	blocked: boolean;
	open(): void;
	bindMenu(row: HTMLButtonElement): void;
}

export class WorkbenchHome extends Disposable {
	readonly element = element('div', 'lp-workbench-home lp-scroll');
	private readonly title = element('h1');
	private readonly heading = element('h2');
	private readonly list = element('div', 'lp-workbench-projects');
	private readonly add: HTMLButtonElement;
	private readonly importButton: HTMLButtonElement;
	private rendered?: { items: WorkbenchHomeItem[]; newTask: boolean; ready: boolean; restoring: boolean };
	private readonly updateRows = new Map<string, HTMLElement[]>();
	private readonly projectButtons = new Map<string, HTMLButtonElement>();
	private readonly updateScope = this._register(new MutableDisposable<DisposableStore>());
	private updatesEnabled = false;

	constructor(private readonly t: StudioLabel, importProjects: () => void, add: (origin: HTMLButtonElement) => void, private readonly commands: ICommandService) {
		super();
		const content = element('div', 'lp-home-content');
		const header = element('header');
		const actions = element('div', 'lp-workbench-actions');
		this.add = button(t('Add from Library', '从仓库添加'), 'library', () => add(this.add), 'lp-outline');
		this.add.setAttribute('aria-haspopup', 'listbox');
		this.importButton = button(t('Import to Workbench', '导入到工作台'), 'folder-opened', importProjects, 'lp-primary');
		this.importButton.setAttribute('aria-haspopup', 'dialog');
		actions.append(this.add, this.importButton);
		header.append(this.title, actions);
		content.append(header, this.heading, this.list);
		this.element.append(content);
		this.element.hidden = true;
	}

	hide(): void {
		this.updateScope.clear();
		this.updateRows.clear();
		this.element.hidden = true;
		this.rendered = undefined;
		this.list.replaceChildren();
	}

	setStoreUpdatesEnabled(enabled: boolean): void {
		if (this.updatesEnabled === enabled) { return; }
		this.updatesEnabled = enabled;
		this.watchStoreUpdates();
	}

	/** Entries from one installation share a lookup, but different copies of a project never do. */
	private watchStoreUpdates(): void {
		this.updateScope.clear();
		if (!this.updatesEnabled || !this.updateRows.size) { return; }
		const scope = this.updateScope.value = new DisposableStore();
		const checks = Array.from(this.updateRows, ([uri, rows]) => {
			let pending = false;
			let installed = false;
			const install = async (ready: boolean) => {
				if (scope.isDisposed || installed) { return false; }
				const result = await this.commands.executeCommand('studio.upgradeStoreInstallation', { uri, waitForInstall: true, install: ready });
				if (result === true && !scope.isDisposed) {
					installed = true;
					for (const control of controls) { control.update(undefined); }
				}
				return result;
			};
			const controls = rows.map(row => {
				const control = scope.add(storeUpgradeControl(this.t, uri, install));
				row.append(control.element);
				scope.add(toDisposable(() => control.element.remove()));
				return control;
			});
			return () => {
				if (pending || installed || scope.isDisposed) { return; }
				pending = true;
				void this.commands.executeCommand<string>('studio.internalGetStoreProjectUpdate', { uri }).then(version => {
					if (!scope.isDisposed && !installed) {
						for (const control of controls) { control.update(version); }
					}
				}, () => undefined).finally(() => { pending = false; });
			};
		});
		const refresh = () => { for (const check of checks) { check(); } };
		scope.add(new IntervalTimer()).cancelAndSet(refresh, 60_000);
		refresh();
	}

	focusProject(key: string, preventScroll = false): void {
		this.projectButtons.get(key)?.focus({ preventScroll });
	}

	update(items: WorkbenchHomeItem[], newTask: boolean, ready: boolean, restoring: boolean): void {
		// History updates do not change project rows. Keep focus and loaded avatars in place.
		const previous = this.rendered;
		if (previous && previous.ready === ready && previous.restoring === restoring && previous.newTask === newTask && previous.items.length === items.length && items.every((item, i) => {
			const old = previous.items[i];
			return item.key === old.key && item.detail === old.detail && item.pinnedAt === old.pinnedAt && item.blocked === old.blocked &&
				item.project.name === old.project.name && item.project.avatarUrl === old.project.avatarUrl && item.project.path === old.project.path &&
				item.project.storeImported === old.project.storeImported && item.project.version === old.project.version;
		})) { return; }
		this.rendered = { items, newTask, ready, restoring };
		const t = this.t;
		this.title.textContent = newTask ? t('New task', '新建任务') : t('Workbench', '工作台');
		this.add.disabled = this.importButton.disabled = !ready;
		this.heading.textContent = newTask ? t('Choose a project', '选择项目') : t('Workbench projects', '工作台项目');
		const focused = this.list.ownerDocument.activeElement;
		const key = isHTMLElement(focused) && this.list.contains(focused) ? focused.dataset.project : undefined;
		const rows = document.createDocumentFragment();
		this.updateRows.clear();
		this.projectButtons.clear();
		for (const item of items) {
			const { project, detail } = item;
			const row = button('', '', item.open, 'lp-workbench-project');
			row.dataset.project = item.key;
			this.projectButtons.set(item.key, row);
			item.bindMenu(row);
			const caption = element('span', 'lp-chat-option-caption');
			const name = element('span', 'lp-workbench-project-name');
			name.append(element('span', 'lp-ellipsis', project.name));
			if (project.remote) {
				const remote = icon('remote');
				remote.classList.add('lp-workbench-remote');
				remote.title = remote.ariaLabel = t('Remote execution', '远程执行');
				name.append(remote);
			}
			if (item.pinnedAt) {
				const pin = icon('pinned');
				pin.title = t('Pinned', '已固定');
				name.append(pin);
			}
			caption.append(name, element('small', 'lp-ellipsis', detail));
			const start = newTask && !item.blocked ? newTaskLabel(project.projectType, t) : undefined;
			const action = item.blocked ? t('Open workspace', '打开工作区') : start ?? t('Open', '打开');
			row.title = [project.name, detail, project.path, action].filter(Boolean).join('\n');
			row.setAttribute('aria-label', [project.name, detail, action].join(' · '));
			row.append(projectMark(project), caption, icon(item.blocked ? 'lock' : start ? 'new-session' : 'chevron-right'));
			if (ready && !newTask && !item.blocked && project.storeImported && project.version && project.uri.startsWith('file:') &&
				!project.builtin && !project.managed && !project.missing && !project.remote && !project.previewOnly) {
				const group = element('div', 'lp-workbench-project-row');
				group.setAttribute('role', 'group');
				group.setAttribute('aria-label', project.name);
				group.append(row);
				const copies = this.updateRows.get(project.uri) ?? [];
				copies.push(group);
				this.updateRows.set(project.uri, copies);
				rows.append(group);
			} else {
				rows.append(row);
			}
		}
		if (!items.length) {
			const status = element('p');
			status.setAttribute('role', 'status');
			status.append(ready && !restoring ? t('No projects in your workbench yet.', '还没有工作台项目') : loadingStatus(t('Restoring workbench…', '正在恢复工作台…')));
			rows.append(status);
		}
		this.list.replaceChildren(rows);
		this.watchStoreUpdates();
		if (key) { this.focusProject(key, true); }
	}
}
