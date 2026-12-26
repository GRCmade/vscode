/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { setActionLoading } from './studioLoading.js';
import { RunOnceScheduler } from '../../base/common/async.js';
import { equals } from '../../base/common/arrays.js';
import { Disposable, DisposableStore, MutableDisposable, toDisposable } from '../../base/common/lifecycle.js';
import { URI } from '../../base/common/uri.js';
import type { IQuickInputService, IQuickPick, IQuickPickItem, QuickPickInput } from '../../platform/quickinput/common/quickInput.js';
import { button, element, icon, type StudioLabel } from './studioUiElements.js';

export { button, element, icon } from './studioUiElements.js';

export interface LaunchpadOption { label: string; glyph: string; visible?(): boolean; run(): void }
export type LaunchpadLabel = StudioLabel;

export class LaunchpadPicker {
	readonly dialog = element('dialog', 'lp-dialog lp-scroll');
	private origin?: HTMLElement;
	private refresh?: () => void;
	private onClose?: () => void;

	constructor(private readonly t: LaunchpadLabel) {
		this.dialog.addEventListener('cancel', e => { e.preventDefault(); this.close(); });
		this.dialog.addEventListener('click', e => {
			const r = this.dialog.getBoundingClientRect();
			if (e.target === this.dialog && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)) { this.close(); }
		});
	}

	close(): void {
		if (!this.dialog.open) { return; }
		this.dialog.close();
		this.onClose?.(); this.onClose = undefined;
		this.refresh = undefined;
		this.origin?.setAttribute('aria-expanded', 'false');
		if (this.origin?.isConnected) { this.origin.focus({ preventScroll: true }); }
		this.origin = undefined;
	}

	update(): void { this.refresh?.(); }

	moveOrigin(replace: (origin: HTMLElement) => HTMLElement | undefined): void {
		if (!this.origin) { return; }
		const next = replace(this.origin);
		if (next && next !== this.origin) {
			this.origin.removeAttribute('aria-expanded');
			this.origin = next;
			next.setAttribute('aria-expanded', 'true');
		}
	}

	importProject(online: boolean, pick: () => Promise<URI[] | undefined>, submit: (folders: URI[]) => void, link: (value: string, remote: boolean) => void, fromLibrary?: () => void): void {
		const t = this.t;
		const origin = this.dialog.ownerDocument.activeElement;
		this.show(fromLibrary ? t('Import to Workbench', '导入到工作台') : t('Import project', '导入项目'), origin instanceof HTMLButtonElement ? origin : undefined);
		const sources = element('div', 'lp-import-sources');
		const body = element('div', 'lp-import-body');
		const error = element('p', 'lp-import-error');
		error.setAttribute('role', 'alert');
		const actions = element('footer', 'lp-modal-actions');
		const folders = new Map<string, URI>();
		const values = ['', '', ''];
		const input = element('input', 'lp-import-value');
		const cancel = button(t('Cancel', '取消'), '', () => this.close());
		let mode = 0;
		let busy = false;
		const confirm = button(t('Import', '导入'), '', () => {
			if (busy || confirm.disabled) { return; }
			const value = input.value.trim();
			if (mode && !/^https?:\/\/\S+$/i.test(value) && !(mode === 2 && /^[\w-]{12}$/.test(value))) {
				error.textContent = mode === 1 ? t('Enter a valid share link.', '请输入有效的分享链接。') : t('Enter a project link or connection code.', '请输入项目链接或连接码。');
				input.focus(); return;
			}
			this.close();
			if (mode === 0) { submit([...folders.values()]); } else { link(value, mode === 2); }
		}, 'lp-primary');
		const validate = () => {
			error.textContent = '';
			confirm.disabled = busy || (mode ? !input.value.trim() : !folders.size);
		};
		input.addEventListener('input', validate);
		input.addEventListener('keydown', e => { if (!e.isComposing && e.key === 'Enter') { confirm.click(); } });
		const add = button(t('Add folder', '添加文件夹'), 'new-folder', async () => {
			if (busy) { return; }
			busy = add.disabled = true; setActionLoading(add, true); validate();
			try {
				const items = await pick();
				if (!this.dialog.open || !body.isConnected) { return; }
				for (const item of items ?? []) { folders.set(item.toString(), item); }
				if (!mode) { render(); }
			} catch (e) { error.textContent = e instanceof Error ? e.message : String(e); }
			finally { busy = add.disabled = false; setActionLoading(add, false); confirm.disabled = mode ? !input.value.trim() : !folders.size; }
		}, 'lp-outline');
		const render = () => {
			validate();
			body.replaceChildren();
			Array.from(sources.children).forEach((b, index) => b.setAttribute('aria-pressed', String(index === mode)));
			if (mode === 0) {
				const list = element('div', 'lp-import-folders lp-scroll');
				for (const [key, folder] of folders) {
					const row = element('div', 'lp-import-folder');
					const path = element('span', '', folder.fsPath);
					path.title = folder.fsPath;
					const remove = button('', 'close', () => { folders.delete(key); render(); add.focus(); }, 'lp-tool');
					remove.title = remove.ariaLabel = t('Remove', '移除') + ' ' + folder.fsPath;
					row.append(icon('folder'), path, remove);
					list.append(row);
				}
				if (!folders.size) { list.append(element('span', '', t('Source folders', '项目文件夹'))); }
				list.append(add);
				body.append(list);
			} else {
				input.placeholder = mode === 1 ? t('Store or console share link', '商店或控制台分享链接') : t('Project link or connection code', '项目链接或连接码');
				input.ariaLabel = input.placeholder;
				input.value = values[mode];
				body.append(input); validate(); input.focus();
			}
		};
		if (online) {
			[t('Local folders', '本地文件夹'), t('Share link', '分享链接'), t('Remote project', '远程项目')].forEach((name, index) => {
				sources.append(button(name, '', () => { values[mode] = input.value; mode = index; render(); }));
			});
			this.dialog.append(sources);
		}
		if (fromLibrary) {
			const library = button(t('Add from Library', '从仓库添加'), 'library', () => { this.close(); fromLibrary(); }, 'lp-import-library');
			actions.append(library);
		}
		actions.append(cancel, confirm);
		this.dialog.append(body, error, actions);
		render(); add.focus();
	}

	private show(title: string, origin?: HTMLElement): void {
		this.close();
		this.origin = origin;
		origin?.setAttribute('aria-expanded', 'true');
		this.dialog.setAttribute('aria-label', title);
		const dismiss = button('', 'close', () => this.close(), 'lp-dismiss');
		dismiss.title = dismiss.ariaLabel = this.t('Close', '关闭');
		const header = element('header', 'lp-modal-head');
		header.append(element('h2', '', title), dismiss);
		this.dialog.replaceChildren(header);
		this.dialog.showModal();
	}

	hosted(title: string, origin: HTMLElement, content: HTMLElement, onClose: () => void): void {
		this.show(title, origin);
		this.dialog.classList.add('lp-inbox-dialog');
		this.dialog.append(content);
		this.onClose = () => {
			this.dialog.classList.remove('lp-inbox-dialog');
			content.remove();
			onClose();
		};
	}

	message(options: { message: string; detail?: string; buttons: string[]; cancelId?: number; defaultId?: number }): Promise<{ response: number }> {
		const origin = this.dialog.ownerDocument.activeElement;
		this.show(options.message, origin instanceof HTMLButtonElement ? origin : undefined);
		if (options.detail) { this.dialog.append(element('p', 'lp-dialog-detail', options.detail)); }
		const actions = element('footer', 'lp-modal-actions');
		this.dialog.append(actions);
		return new Promise(resolve => {
			let response = options.cancelId ?? -1;
			this.onClose = () => resolve({ response });
			const controls = options.buttons.map((label, index) => button(label, '', () => { response = index; this.close(); }, index === 0 ? 'lp-primary' : 'lp-secondary'));
			actions.append(...controls.slice(1).reverse(), controls[0]);
			controls[options.defaultId ?? 0].focus();
		});
	}

	choices(title: string, options: LaunchpadOption[], origin: HTMLElement, detail?: string | HTMLElement): void {
		this.show(title, origin);
		if (detail) { this.dialog.append(typeof detail === 'string' ? element('p', 'lp-dialog-detail', detail) : detail); }
		const choices = options.map(item => {
			const choice = button(item.label, item.glyph, () => { this.close(); item.run(); }, 'lp-choice');
			choice.append(icon('chevron-right'));
			return choice;
		});
		this.dialog.append(...choices);
		const close = this.dialog.querySelector<HTMLButtonElement>('.lp-dismiss')!;
		const first = () => choices.find(choice => !choice.hidden) ?? close;
		this.refresh = () => {
			const active = document.activeElement;
			for (const [index, choice] of choices.entries()) {
				choice.hidden = options[index].visible?.() === false;
			}
			if (choices.some(choice => choice === active && choice.hidden)) { first().focus({ preventScroll: true }); }
		};
		this.refresh();
		first().focus({ preventScroll: true });
	}
}

export interface LaunchpadSearchOption extends LaunchpadOption {
	id?: string; description?: string; avatarUrl?: string; section?: string; detail?: string; alwaysShow?: boolean;
}
export interface HistoryHit { key: string; id: string; excerpt: string }
interface SearchScope {
	origin: HTMLElement;
	placeholder: string;
	empty: string;
	options(): LaunchpadSearchOption[];
}
type SearchItem = IQuickPickItem & ({ run(): void } | { nextMode: boolean });

/** Reuse the workbench Quick Pick without exposing project-window commands on the launchpad. */
export class LaunchpadSearch extends Disposable {
	private readonly session = this._register(new MutableDisposable<{
		pick: IQuickPick<SearchItem, { useSeparators: true }>;
		scope?: SearchScope;
		update(): void;
		dispose(): void;
	}>());

	constructor(
		private readonly t: LaunchpadLabel,
		private readonly quickInput: IQuickInputService,
		private readonly origin: HTMLButtonElement,
		private readonly options: (commands: boolean, query: string, hits: readonly HistoryHit[]) => LaunchpadSearchOption[],
		private readonly searchMessages: (query: string) => Promise<readonly HistoryHit[]>,
	) { super(); }

	get isOpen(): boolean { return !!this.session.value; }
	close(): void { this.session.value?.pick.hide(); }
	update(): void { this.session.value?.update(); }

	show(commands: boolean, scope?: SearchScope): void {
		const open = this.session.value;
		if (open && !open.scope && !scope) {
			open.pick.value = commands ? '>' : '';
			this.quickInput.focus();
			return;
		}
		if (open) { this.close(); }
		const t = this.t;
		const disposables = new DisposableStore();
		const pick = disposables.add(this.quickInput.createQuickPick<SearchItem>({ useSeparators: true }));
		pick.contextKey = 'studioQuickInput';
		pick.matchOnDescription = true;
		pick.matchOnDetail = true;
		pick.sortByLabel = false;
		pick.value = commands ? '>' : '';
		pick.valueSelection = [pick.value.length, pick.value.length];
		pick.filterValue = value => {
			const query = value.trimStart();
			return !scope && query.startsWith('>') ? query.slice(1).trimStart() : query;
		};
		let query = '';
		let hits: readonly HistoryHit[] = [];
		let generation = 0;
		let searching = false;
		const cancel = () => {
			generation++;
			if (searching) { void this.searchMessages(''); }
			searching = false;
			pick.busy = false;
		};
		const lookup = disposables.add(new RunOnceScheduler(async () => {
			const revision = generation;
			searching = true;
			pick.busy = true;
			const matches = await this.searchMessages(query).catch(() => []);
			if (revision !== generation) { return; }
			searching = false;
			pick.busy = false;
			hits = matches;
			update();
		}, 220));
		const update = (preserveSelection = true) => {
			const hasQuery = !!query;
			const options = scope ? scope.options() : this.options(commands, query, hits);
			const items: QuickPickInput<SearchItem>[] = [];
			let previousSection: string | undefined;
			const quickActions = !scope && !commands && !hasQuery;
			if (quickActions) { items.push({ type: 'separator', label: t('Quick actions', '快捷操作') }); }
			if (!scope && commands && !hasQuery) { items.push({ type: 'separator', label: t('Commands', '命令') }); }
			for (const { id, label, description, detail, section, glyph, avatarUrl, run, alwaysShow } of options) {
				if (section && section !== previousSection) {
					items.push({ type: 'separator', label: section });
					previousSection = section;
				}
				items.push({ id, label, description, detail, alwaysShow,
					iconClass: `codicon codicon-${glyph}`, iconPath: avatarUrl ? { dark: URI.parse(avatarUrl) } : undefined, run });
			}
			if (quickActions) {
				const end = items.findIndex((item, index) => index > 0 && item.type === 'separator');
				items.splice(end < 0 ? items.length : end, 0, { label: t('Show and Run Commands', '显示并运行命令'), description: '>', iconClass: 'codicon codicon-terminal', nextMode: true });
			}
			if (!scope && commands && !hasQuery) {
				items.push({ type: 'separator' }, { label: t('Search projects', '搜索项目'), iconClass: 'codicon codicon-search', nextMode: false });
			}
			const placeholder = scope?.placeholder ?? (commands ? t('Find a command', '查找命令') : t('Search projects, chats, messages and runs', '搜索项目、对话、消息和运行记录'));
			if (pick.placeholder !== placeholder) { pick.placeholder = placeholder; }
			const prompt = !commands && !options.length ? scope?.empty ?? t('No open history yet.', '还没有打开记录。') : undefined;
			if (pick.prompt !== prompt) { pick.prompt = prompt; }
			// Launchpad refreshes also include unrelated account, window and notification updates.
			if (!equals(pick.items, items, (a, b) => {
				if (a.type === 'separator' || b.type === 'separator') {
					return a.type === b.type && a.label === b.label;
				}
				return a.id === b.id && a.label === b.label && a.description === b.description && a.detail === b.detail && a.alwaysShow === b.alwaysShow && a.iconClass === b.iconClass
					&& a.iconPath?.dark.toString() === b.iconPath?.dark.toString();
			})) {
				const active = preserveSelection && pick.activeItems?.[0]?.id;
				pick.items = items;
				const retained = active && items.find((item): item is SearchItem => item.type !== 'separator' && item.id === active);
				if (retained) { pick.activeItems = [retained]; }
			}
		};
		disposables.add(pick.onDidChangeValue(value => {
			if (scope) { return; }
			const nextCommands = value.trimStart().startsWith('>');
			const nextQuery = pick.filterValue(value).trim();
			if (commands === nextCommands && query === nextQuery) { return; }
			commands = nextCommands;
			query = nextQuery;
			lookup.cancel();
			cancel();
			hits = [];
			update(false);
			if (!commands && query && query.length <= 256) { pick.busy = true; lookup.schedule(); }
		}));
		disposables.add(pick.onDidAccept(() => {
			const item = pick.selectedItems[0];
			if (!item) { return; }
			if ('nextMode' in item) {
				pick.value = item.nextMode ? '>' : '';
				this.quickInput.focus();
			} else {
				pick.hide();
				item.run();
			}
		}));
		disposables.add(pick.onDidHide(() => this.session.clear()));
		disposables.add(toDisposable(() => {
			cancel();
			this.origin.setAttribute('aria-expanded', 'false');
			scope?.origin.setAttribute('aria-expanded', 'false');
		}));
		this.session.value = { pick, scope, update, dispose: () => disposables.dispose() };
		this.origin.setAttribute('aria-expanded', 'true');
		scope?.origin.setAttribute('aria-expanded', 'true');
		update();
		pick.show();
	}
}
