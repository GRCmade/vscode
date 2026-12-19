/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { equals } from '../../base/common/arrays.js';
import { Disposable, DisposableStore, MutableDisposable, toDisposable } from '../../base/common/lifecycle.js';
import { URI } from '../../base/common/uri.js';
import type { IQuickInputService, IQuickPick, IQuickPickItem, QuickPickInput } from '../../platform/quickinput/common/quickInput.js';
import { button, element, type StudioLabel } from './studioUiElements.js';

export { button, element, icon } from './studioUiElements.js';

export interface LaunchpadOption { label: string; glyph: string; visible?(): boolean; run(): void }
export type LaunchpadLabel = StudioLabel;

export class LaunchpadPicker {
	readonly dialog = element('dialog', 'lp-dialog lp-scroll');
	private origin?: HTMLElement;
	private refresh?: () => void;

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

	choices(title: string, options: LaunchpadOption[], origin: HTMLElement, detail?: string | HTMLElement): void {
		this.close();
		this.origin = origin;
		origin.setAttribute('aria-expanded', 'true');
		this.dialog.setAttribute('aria-label', title);
		this.dialog.replaceChildren();
		this.dialog.showModal();
		this.dialog.append(element('h2', '', title));
		if (detail) { this.dialog.append(typeof detail === 'string' ? element('p', 'lp-dialog-detail', detail) : detail); }
		const choices = options.map(item => button(item.label, item.glyph, () => { this.close(); item.run(); }, 'lp-choice'));
		this.dialog.append(...choices);
		const close = button(this.t('Close', '关闭'), 'close', () => this.close(), 'lp-dismiss');
		this.dialog.append(close);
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

interface LaunchpadSearchOption extends LaunchpadOption { id?: string; description?: string; avatarUrl?: string }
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
		private readonly options: (commands: boolean) => LaunchpadSearchOption[],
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
		pick.matchOnDescription = true;
		pick.sortByLabel = false;
		pick.value = commands ? '>' : '';
		pick.valueSelection = [pick.value.length, pick.value.length];
		pick.filterValue = value => {
			const query = value.trimStart();
			return !scope && query.startsWith('>') ? query.slice(1).trimStart() : query;
		};
		let hasQuery = false;
		const update = () => {
			const options = scope ? scope.options() : this.options(commands);
			const items: QuickPickInput<SearchItem>[] = [];
			if (!scope && !commands && !hasQuery) {
				items.push({ label: t('Show and Run Commands', '显示并运行命令'), description: '>', iconClass: 'codicon codicon-terminal', nextMode: true });
			}
			if (!scope && options.length && !hasQuery) {
				items.push({ type: 'separator', label: commands ? t('Commands', '命令') : t('Recently opened projects', '最近打开的项目') });
			}
			items.push(...options.map(({ id, label, description, glyph, avatarUrl, run }) => ({ id, label, description,
				iconClass: `codicon codicon-${glyph}`, iconPath: avatarUrl ? { dark: URI.parse(avatarUrl) } : undefined, run })));
			if (!scope && commands && !hasQuery) {
				items.push({ type: 'separator' }, { label: t('Search projects', '搜索项目'), iconClass: 'codicon codicon-search', nextMode: false });
			}
			const placeholder = scope?.placeholder ?? (commands ? t('Find a command', '查找命令') : t('Search by project name or path', '按名称或路径搜索项目'));
			if (pick.placeholder !== placeholder) { pick.placeholder = placeholder; }
			const prompt = !commands && !options.length ? scope?.empty ?? t('No open history yet.', '还没有打开记录。') : undefined;
			if (pick.prompt !== prompt) { pick.prompt = prompt; }
			// Launchpad refreshes also include unrelated account, window and notification updates.
			if (!equals(pick.items, items, (a, b) => {
				if (a.type === 'separator' || b.type === 'separator') {
					return a.type === b.type && a.label === b.label;
				}
				return a.id === b.id && a.label === b.label && a.description === b.description && a.iconClass === b.iconClass
					&& a.iconPath?.dark.toString() === b.iconPath?.dark.toString();
			})) {
				pick.items = items;
			}
		};
		disposables.add(pick.onDidChangeValue(value => {
			if (scope) { return; }
			const nextCommands = value.trimStart().startsWith('>');
			const nextHasQuery = !!pick.filterValue(value).trim();
			if (commands !== nextCommands || hasQuery !== nextHasQuery) {
				commands = nextCommands;
				hasQuery = nextHasQuery;
				update();
			}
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
