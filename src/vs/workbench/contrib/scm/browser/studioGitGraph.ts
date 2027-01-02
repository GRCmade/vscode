/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/scm.css';
import { isHTMLElement } from '../../../../base/browser/dom.js';
import { RunOnceScheduler } from '../../../../base/common/async.js';
import { cancelOnDispose } from '../../../../base/common/cancellation.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { safeIntl } from '../../../../base/common/date.js';
import { Event } from '../../../../base/common/event.js';
import { Disposable, DisposableStore, toDisposable } from '../../../../base/common/lifecycle.js';
import { autorun } from '../../../../base/common/observable.js';
import { basename, relativePath } from '../../../../base/common/resources.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { URI } from '../../../../base/common/uri.js';
import { ActionListItemKind, IActionListItem } from '../../../../platform/actionWidget/browser/actionList.js';
import { IActionWidgetService } from '../../../../platform/actionWidget/browser/actionWidget.js';
import { IClipboardService } from '../../../../platform/clipboard/common/clipboardService.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { asCssVariable } from '../../../../platform/theme/common/colorUtils.js';
import { IWorkspaceTrustManagementService } from '../../../../platform/workspace/common/workspaceTrust.js';
import { loadingStatus, setActionLoading, StudioLoading } from '../../../browser/studioLoading.js';
import { button, element, icon, type StudioLabel } from '../../../browser/studioUiElements.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { ISCMHistoryItem, ISCMHistoryItemChange, ISCMHistoryItemRef, ISCMHistoryProvider } from '../common/history.js';
import { ISCMRepository, ISCMResource } from '../common/scm.js';
import { historyItemRefColor, renderSCMHistoryItemGraph, SWIMLANE_WIDTH, toISCMHistoryItemViewModelArray } from './scmHistory.js';

interface GitGraphSource {
	readonly repositories: () => readonly ISCMRepository[];
	readonly onDidChange: Event<void>;
}

const pageSize = 100;
const workingTree = 'studio:working-tree';

interface GraphFile extends ISCMHistoryItemChange {
	readonly kind?: 'added' | 'deleted' | 'renamed' | 'modified';
	readonly insertions?: number;
	readonly deletions?: number;
	readonly resource?: ISCMResource;
}

interface GraphDetails {
	readonly files: GraphFile[];
	readonly committer?: string;
	readonly email?: string;
	readonly timestamp?: number;
	readonly message?: string;
}

interface GraphChoice {
	readonly id: string;
	readonly label: string;
	readonly glyph: ThemeIcon;
	readonly section?: string;
	readonly description?: string;
}

/** The toolbar shows the current value. Only the open picker builds a searchable list. */
class GraphFilter extends Disposable {
	readonly trigger: HTMLButtonElement;
	private choices: GraphChoice[] = [];
	private open = false;

	constructor(
		private readonly widget: IActionWidgetService,
		private readonly name: string,
		private readonly placeholder: string,
		className: string,
		private readonly select: (id: string) => void,
	) {
		super();
		this.trigger = button('', '', () => this.show(), 'sg-filter ' + className);
		this.trigger.setAttribute('aria-haspopup', 'listbox');
		this.trigger.setAttribute('aria-expanded', 'false');
		this.trigger.onkeydown = event => {
			if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
				event.preventDefault();
				event.stopPropagation();
				this.show();
			}
		};
		this._register(toDisposable(() => this.dismiss()));
	}

	get value(): string { return this.trigger.value; }

	update(choices: GraphChoice[], selected: string, enabled: boolean): void {
		this.choices = choices;
		const current = choices.find(choice => choice.id === selected) ?? choices[0];
		this.trigger.value = current?.id ?? '';
		this.trigger.disabled = !enabled;
		this.trigger.ariaLabel = [this.name, current?.label, current?.description].filter(Boolean).join(' · ');
		this.trigger.replaceChildren(icon(current?.glyph.id ?? 'repo'), element('span', 'sg-filter-value', current?.label ?? this.name), icon('chevron-down'));
		if (!enabled) { this.dismiss(); }
		else if (this.open) { this.widget.updateItems(this.items()); }
	}

	private items() {
		const items: IActionListItem<{ id: string; checked: boolean }>[] = [];
		let section: string | undefined;
		for (const choice of this.choices) {
			if (choice.section && choice.section !== section) {
				section = choice.section;
				items.push({ kind: ActionListItemKind.Separator, label: section });
			}
			const checked = this.value === choice.id;
			items.push({
				kind: ActionListItemKind.Action, label: choice.label, description: choice.description,
				group: { title: '', icon: checked ? Codicon.check : choice.glyph },
				item: { id: choice.id, checked },
			});
		}
		return items;
	}

	private show(): void {
		if (this.widget.isVisible || this.open || this.trigger.disabled) { return; }
		this.open = true;
		this.trigger.setAttribute('aria-expanded', 'true');
		this.widget.show('studio.gitGraphFilter', false, this.items(), {
			onSelect: choice => {
				this.widget.hide();
				if (choice.id !== this.value && this.choices.some(item => item.id === choice.id)) { this.select(choice.id); }
			},
			onHide: () => {
				this.trigger.setAttribute('aria-expanded', 'false');
				if (this.open && this.trigger.isConnected) { this.trigger.focus({ preventScroll: true }); }
				this.open = false;
			},
		}, this.trigger, undefined, [], {
			getWidgetAriaLabel: () => this.name,
			isChecked: entry => entry.item?.checked,
		}, {
			widgetClassName: 'sg-filter-menu', minWidth: 236, maxWidth: 420, maxVisibleItems: 12,
			showFilter: this.choices.length > 6, filterPlaceholder: this.placeholder, filterAsCombobox: true, focusFilterOnOpen: true,
			hideDefaultKeybindingTooltip: true, multipleSelectionSupport: false,
		});
	}

	dismiss(): void {
		if (this.open) {
			this.open = false;
			this.widget.hide(true);
		}
	}
}

function referenceLabel(ref: ISCMHistoryItemRef, current: boolean): HTMLElement {
	const tag = ref.id.startsWith('refs/tags/');
	const remote = ref.id.startsWith('refs/remotes/');
	const label = element('span', 'sg-ref');
	label.classList.toggle('sg-current', current);
	label.style.setProperty('--ref-color', asCssVariable(ref.color ?? historyItemRefColor));
	label.append(icon(tag ? 'tag' : remote ? 'cloud' : 'git-branch'), element('span', 'sg-ref-name', ref.name));
	return label;
}

/** Group local and remote names only when both decorate this exact commit. */
function rowLabels(item: ISCMHistoryItem, head: ISCMHistoryItemRef | undefined): HTMLElement {
	const labels = element('span', 'sg-labels');
	const refs = item.references ?? [];
	const local = new Map<string, HTMLElement>();
	for (const ref of refs) {
		if (ref.id.startsWith('refs/heads/')) {
			local.set(ref.name, referenceLabel(ref, ref.id === head?.id));
		}
	}
	if (item.id === head?.revision && !refs.some(ref => ref.id === head.id)) {
		labels.append(referenceLabel({ id: 'HEAD', name: 'HEAD' }, true));
	}
	for (const ref of refs) {
		const slash = ref.name.indexOf('/');
		const branch = ref.id.startsWith('refs/remotes/') && slash > 0 ? local.get(ref.name.slice(slash + 1)) : undefined;
		if (branch) {
			branch.append(element('em', 'sg-remote', ref.name.slice(0, slash)));
		} else {
			const label = ref.id.startsWith('refs/heads/') ? local.get(ref.name) : undefined;
			labels.append(label ?? referenceLabel(ref, ref.id === head?.id));
		}
	}
	if (labels.childElementCount > 2) {
		labels.append(element('span', 'sg-extra', '+' + (labels.childElementCount - 1)));
	}
	return labels;
}

/** A read-only graph backed exclusively by the Git repositories supplied by its host. */
export class StudioGitGraph extends Disposable {
	private readonly root = element('div', 'studio-git-graph lp-native-surface');
	private readonly repositories: GraphFilter;
	private readonly branches: GraphFilter;
	private readonly remotes = element('input', 'sg-remotes');
	private readonly refresh = button('', 'refresh', () => void this.load(), 'sg-refresh');
	private readonly status = element('div', 'sg-status');
	private readonly table = element('div', 'sg-table');
	private readonly header = element('div', 'sg-header');
	private readonly list = element('div', 'sg-list');
	private readonly details = element('section', 'sg-details');
	private readonly tracks = element('div', 'sg-tracks');
	private readonly rows = new Map<string, HTMLButtonElement>();
	private readonly resources = this._register(new RunOnceScheduler(() => this.refreshWorkingTree(), 180));
	private readonly binding = this._register(new DisposableStore());
	private readonly request = this._register(new DisposableStore());
	private readonly selection = this._register(new DisposableStore());
	private readonly schedule = this._register(new RunOnceScheduler(() => void this.load(), 200));
	private readonly date: Intl.DateTimeFormat;
	private readonly dateTime: Intl.DateTimeFormat;
	private repository?: ISCMRepository;
	private history?: ISCMHistoryProvider;
	private references: ISCMHistoryItemRef[] = [];
	private items: ISCMHistoryItem[] = [];
	private selected?: string;
	private expanded?: HTMLButtonElement;
	private tabStop?: HTMLButtonElement;
	private more?: HTMLButtonElement;
	private dirty = true;

	constructor(
		parent: HTMLElement,
		private readonly source: GitGraphSource,
		private readonly t: StudioLabel,
		@ICommandService private readonly commands: ICommandService,
		@IClipboardService private readonly clipboard: IClipboardService,
		@IWorkspaceTrustManagementService private readonly trust: IWorkspaceTrustManagementService,
		@IActionWidgetService widget: IActionWidgetService,
		@IHoverService hover: IHoverService,
		@IEditorService private readonly editors: IEditorService,
	) {
		super();
		const locale = t('en', 'zh-CN');
		this.date = safeIntl.DateTimeFormat(locale, { dateStyle: 'medium' }).value;
		this.dateTime = safeIntl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'long' }).value;
		const toolbar = element('div', 'sg-toolbar');
		this.repositories = this._register(new GraphFilter(widget, t('Repository', '仓库'), t('Search repositories', '搜索仓库'), 'sg-repositories', id => this.bind(id)));
		this.branches = this._register(new GraphFilter(widget, t('Branches', '分支'), t('Search branches and tags', '搜索分支和标签'), 'sg-branches', id => {
			this.renderFilters(id, this.history?.historyItemRef.get());
			this.reset();
			void this.load();
		}));
		this.refresh.ariaLabel = t('Refresh Git Graph', '刷新提交图');
		for (const trigger of [this.repositories.trigger, this.branches.trigger, this.refresh]) {
			this._register(hover.setupDelayedHover(trigger, () => ({ content: trigger.ariaExpanded === 'true' ? '' : trigger.ariaLabel ?? '' })));
		}
		const remoteLabel = element('label', 'sg-remote-toggle');
		this.remotes.type = 'checkbox';
		this.remotes.checked = true;
		this.remotes.ariaLabel = t('Show remote branches', '显示远程分支');
		this.remotes.onchange = () => {
			this.reset();
			void this.load();
		};
		remoteLabel.append(this.remotes, icon('cloud'), element('span', 'sg-remote-label', this.remotes.ariaLabel));
		this._register(hover.setupDelayedHover(remoteLabel, { content: this.remotes.ariaLabel }));
		toolbar.append(this.repositories.trigger, this.branches.trigger, remoteLabel, this.refresh);
		this.status.setAttribute('role', 'status');
		this.header.append(element('span', 'sg-lanes', t('Graph', '提交图')), element('span', 'sg-summary', t('Description', '提交说明')),
			element('span', 'sg-date', t('Date', '日期')), element('span', 'sg-author', t('Author', '作者')), element('span', 'sg-hash', t('Commit', '提交')));
		this.list.setAttribute('role', 'group');
		this.list.ariaLabel = t('Commit history', '提交历史');
		this.details.ariaLabel = t('Commit details', '提交详情');
		this.list.onkeydown = event => this.navigate(event);
		this.root.onkeydown = event => {
			if (event.key === 'Escape' && this.selected) {
				event.stopPropagation();
				this.closeDetails();
				this.focus();
			}
		};
		this.root.hidden = this.details.hidden = this.header.hidden = true;
		this.table.append(this.header, this.list);
		this.root.append(toolbar, this.status, this.table);
		parent.append(this.root);
		this._register(toDisposable(() => this.root.remove()));
		this._register(source.onDidChange(() => this.bind()));
		this._register(trust.onDidChangeTrust(() => this.bind()));
	}

	setVisible(visible: boolean): void {
		if (visible === !this.root.hidden) { return; }
		this.root.hidden = !visible;
		if (visible) {
			this.bind();
			if (this.dirty) { void this.load(); }
			else { this.refreshWorkingTree(); }
		} else {
			this.resources.cancel();
			this.repositories.dismiss();
			this.branches.dismiss();
			this.schedule.cancel();
			this.request.clear();
		}
	}

	focus(): void {
		(this.tabStop ?? this.branches.trigger).focus();
	}

	private bind(id?: string): void {
		const repos = this.trust.isWorkspaceTrusted() ? this.source.repositories() : [];
		const repo = repos.find(item => id ? item.id === id : item === this.repository) ?? repos[0];
		const names = new Map<string, number>();
		for (const { provider } of repos) { names.set(provider.name, (names.get(provider.name) ?? 0) + 1); }
		this.repositories.update(repos.map(({ id, provider }) => ({
			id, label: provider.name, glyph: Codicon.repo,
			description: names.get(provider.name) === 1 ? undefined : provider.rootUri?.fsPath,
		})), repo?.id ?? '', !!repo);
		if (repo && this.repository === repo) { return; }
		this.binding.clear();
		this.repository = repo;
		this.history = undefined;
		this.references = [];
		this.renderFilters('', undefined);
		this.reset();
		this.refresh.disabled = !repo;
		if (!repo) {
			this.status.textContent = this.t('No trusted Git repository is open.', '没有已打开且受信任的 Git 仓库。');
			return;
		}
		let head: string | undefined;
		this.binding.add(Event.any(repo.provider.onDidChangeResources, repo.provider.onDidChangeResourceGroups)(() => {
			if (!this.root.hidden) { this.resources.schedule(); }
		}));
		this.binding.add(autorun(reader => {
			const history = repo.provider.historyProvider.read(reader);
			const ref = history?.historyItemRef.read(reader);
			const changes = history?.historyItemRefChanges.read(reader);
			const next = ref ? ref.id + ':' + ref.revision : '';
			if (history === this.history && head === next && !changes?.added.length && !changes?.removed.length && !changes?.modified.length) { return; }
			head = next;
			if (this.history !== history) { this.reset(); }
			this.history = history;
			this.dirty = true;
			this.request.clear();
			if (!this.root.hidden) { this.schedule.schedule(this.items.length ? 200 : 0); }
		}));
	}

	private reset(): void {
		this.resources.cancel();
		this.schedule.cancel();
		this.request.clear();
		this.closeDetails();
		this.more = this.tabStop = undefined;
		this.items = [];
		this.rows.clear();
		this.list.replaceChildren();
		this.list.scrollTop = 0;
		this.table.scrollLeft = 0;
		this.header.hidden = true;
		this.status.replaceChildren();
		this.dirty = true;
	}

	private async load(append = false): Promise<void> {
		this.schedule.cancel();
		this.request.clear();
		const history = this.history;
		const repo = this.repository;
		if (this.root.hidden || !repo || this._store.isDisposed) { return; }
		if (!history) {
			this.status.textContent = this.t('Git history is unavailable. Try refreshing the graph.', '暂时无法读取 Git 历史，请刷新提交图。');
			this.branches.trigger.disabled = true;
			return;
		}
		const token = cancelOnDispose(this.request);
		const selected = this.branches.value;
		const loading = this.t('Loading commits…', '正在加载提交…');
		this.dirty = true;
		this.refresh.disabled = true;
		this.root.setAttribute('aria-busy', 'true');
		const more = this.more;
		if (more) { more.disabled = true; }
		if (!this.items.length) {
			this.status.replaceChildren();
			this.list.replaceChildren(new StudioLoading().update(repo.provider.name, loading, 'git-merge'));
		} else {
			this.status.replaceChildren(loadingStatus(loading));
		}
		this.request.add(toDisposable(() => {
			this.refresh.disabled = false;
			this.root.removeAttribute('aria-busy');
			if (more) { more.disabled = false; }
		}));
		try {
			const head = history.historyItemRef.get();
			if (!append) {
				const refs = (await history.provideHistoryItemRefs(undefined, token))?.filter(ref => this.includeRef(ref));
				if (token.isCancellationRequested) { return; }
				if (!refs) { throw new Error(); }
				// A detached worktree's HEAD may not be reachable from any branch.
				this.references = head?.revision && !refs.some(ref => ref.id === head.id) ? [head, ...refs] : refs;
				this.renderFilters(selected, head);
			}
			const filter = this.branches.value;
			const refs = filter ? this.references.filter(ref => ref.id === filter) : this.references;
			const tips = [...new Set(refs.map(ref => ref.revision ?? ref.id))];
			const skip = append ? this.items.length : 0;
			const limit = append ? pageSize : Math.max(pageSize, this.items.length);
			const page = tips.length ? await history.provideHistoryItems({ historyItemRefs: tips, skip, limit: limit + 1 }, token) : [];
			if (token.isCancellationRequested) { return; }
			if (!page) { throw new Error(); }
			const next = page.slice(0, limit).map(item => ({ ...item, references: item.references?.filter(ref => this.includeRef(ref)) }));
			this.items = [...this.items.slice(0, skip), ...next];
			this.renderRows(head, page.length > limit);
			this.status.textContent = this.rows.size ? '' : this.t('No commits yet.', '暂无提交。');
		} catch {
			if (token.isCancellationRequested) { return; }
			if (!this.items.length) { this.list.replaceChildren(); }
			this.status.replaceChildren(element('span', '', this.t('Could not load commits.', '无法读取提交。')),
				button(this.t('Retry', '重试'), 'refresh', () => void this.load(append)));
		} finally {
			if (!token.isCancellationRequested) {
				this.dirty = false;
				this.request.clear();
			}
		}
	}

	private includeRef(ref: ISCMHistoryItemRef): boolean {
		return this.remotes.checked || !ref.id.startsWith('refs/remotes/');
	}

	private workingFiles(): Map<string, ISCMResource> {
		const files = new Map<string, ISCMResource>();
		for (const group of this.repository?.provider.groups ?? []) {
			for (const resource of group.resources) {
				const key = resource.sourceUri.toString();
				if (!files.has(key) || group.id === 'workingTree') { files.set(key, resource); }
			}
		}
		return files;
	}

	private refreshWorkingTree(): void {
		if (this.dirty || !this.repository || !this.history || this.root.hidden) { return; }
		const head = this.history.historyItemRef.get();
		if (this.branches.value && this.branches.value !== head?.id) { return; }
		const count = this.workingFiles().size;
		const expanded = this.selected === workingTree;
		if (expanded) { this.closeDetails(); }
		if (Number(this.rows.get(workingTree)?.dataset.count ?? 0) !== count) {
			this.renderRows(head, !!this.more);
			this.status.textContent = this.rows.size ? '' : this.t('No commits yet.', '暂无提交。');
		}
		if (expanded) { this.rows.get(workingTree)?.click(); }
	}

	private renderFilters(selected: string, head: ISCMHistoryItemRef | undefined): void {
		const { t } = this;
		const groups: GraphChoice[][] = [[], [], []];
		const sections = [t('Local branches', '本地分支'), t('Remote branches', '远程分支'), t('Tags', '标签')];
		const glyphs = [Codicon.gitBranch, Codicon.cloud, Codicon.tag];
		for (const ref of this.references) {
			const group = ref.id.startsWith('refs/tags/') ? 2 : ref.id.startsWith('refs/remotes/') ? 1 : 0;
			const choice = { id: ref.id, label: ref.name, glyph: glyphs[group], section: sections[group] };
			if (ref.id === head?.id) { groups[group].unshift({ ...choice, description: 'HEAD' }); }
			else { groups[group].push(choice); }
		}
		this.branches.update([{ id: '', label: t('All branches', '全部分支'), glyph: Codicon.gitBranch }, ...groups.flat()], selected, this.references.length > 0);
	}

	private renderRows(head: ISCMHistoryItemRef | undefined, more: boolean): void {
		const colors = new Map<string, string | undefined>(this.references.map(ref => [ref.id, undefined]));
		if (head) { colors.set(head.id, historyItemRefColor); }
		const count = !this.branches.value || this.branches.value === head?.id ? this.workingFiles().size : 0;
		const work: ISCMHistoryItem = {
			id: workingTree, parentIds: head?.revision ? [head.revision] : [], message: '',
			subject: this.t('Uncommitted changes', '未提交的更改') + ' (' + count + ')',
			references: [{ id: workingTree, name: '' }],
		};
		colors.set(workingTree, 'descriptionForeground');
		const models = toISCMHistoryItemViewModelArray(count ? [work, ...this.items] : this.items, colors, head);
		this.rows.clear();
		const scroll = this.list.scrollTop;
		const focused = this.list.matches(':focus-within');
		const active = this.tabStop?.dataset.commit;
		const rows = document.createDocumentFragment();
		let width = 0;
		let tabStop: HTMLButtonElement | undefined;
		let first: HTMLButtonElement | undefined;
		for (const model of models) {
			const item = model.historyItem;
			const current = model.kind === 'HEAD';
			const working = item.id === workingTree;
			const drawTracks = () => {
				this.tracks.replaceChildren(...model.outputSwimlanes.map(lane => {
					const track = element('span');
					track.style.borderColor = asCssVariable(lane.color);
					return track;
				}));
			};
			const row = button('', '', () => {
				drawTracks();
				void this.toggleDetails(item, row);
			}, 'sg-row');
			this.rows.set(item.id, row);
			if (working) { row.classList.add('sg-working'); row.dataset.count = String(count); }
			row.dataset.commit = item.id;
			row.classList.toggle('sg-head', current);
			row.setAttribute('aria-expanded', String(this.selected === item.id));
			row.tabIndex = -1;
			first ??= row;
			if (this.selected === item.id) { this.expanded = row; }
			if (active === item.id) { tabStop = row; }
			const lanes = element('span', 'sg-lanes');
			const svg = renderSCMHistoryItemGraph(model);
			svg.setAttribute('aria-hidden', 'true');
			width = Math.max(width, (Math.max(model.inputSwimlanes.length, model.outputSwimlanes.length, 1) + 1) * SWIMLANE_WIDTH);
			lanes.append(svg);
			const summary = element('span', 'sg-summary');
			if (!working) { summary.append(rowLabels(item, head)); }
			summary.append(element('span', 'sg-subject', item.subject));
			row.append(lanes, summary, element('span', 'sg-date', item.timestamp === undefined ? '' : this.date.format(item.timestamp)),
				element('span', 'sg-author', item.author), element('span', 'sg-hash', working ? '' : item.displayId ?? item.id.slice(0, 8)));
			rows.append(row);
			if (this.selected === item.id) { drawTracks(); rows.append(this.details); }
		}
		if (this.selected && !this.rows.has(this.selected)) { this.closeDetails(); }
		this.root.style.setProperty('--sg-width', (width + 16) + 'px');
		this.header.hidden = !this.rows.size;
		this.more = more ? button(this.t('Load more', '加载更多'), 'chevron-down', () => void this.load(true), 'sg-more') : undefined;
		if (this.more) { rows.append(this.more); }
		this.list.replaceChildren(rows);
		this.tabStop = tabStop ?? first;
		if (this.tabStop) {
			this.tabStop.tabIndex = 0;
			if (focused) { this.tabStop.focus({ preventScroll: true }); }
		}
		this.list.scrollTop = scroll;
	}

	private navigate(event: KeyboardEvent): void {
		const row = event.target as HTMLElement;
		if (!row.classList.contains('sg-row')) { return; }
		const target = event.key === 'ArrowDown' ? row.nextElementSibling : event.key === 'ArrowUp' ? row.previousElementSibling :
			event.key === 'Home' ? this.list.firstElementChild : event.key === 'End' ? this.list.lastElementChild : undefined;
		const next = target === this.details ? event.key === 'ArrowUp' || event.key === 'End' ? target.previousElementSibling : target.nextElementSibling : target;
		if (!isHTMLElement(next)) { return; }
		event.preventDefault();
		if (next.classList.contains('sg-row')) {
			row.tabIndex = -1;
			next.tabIndex = 0;
			this.tabStop = next as HTMLButtonElement;
		}
		next.focus();
	}

	private closeDetails(): void {
		this.selection.clear();
		this.selected = undefined;
		this.details.hidden = true;
		this.details.remove();
		this.details.replaceChildren();
		this.expanded?.setAttribute('aria-expanded', 'false');
		this.expanded = undefined;
	}

	private async revealParent(id: string): Promise<void> {
		const selected = this.selected;
		while (this.more && !this.rows.has(id) && !this.dirty && !this._store.isDisposed) {
			const length = this.items.length;
			await this.load(true);
			if (this.selected !== selected || this.root.hidden || this.items.length <= length) { return; }
		}
		if (this.selected !== selected || this.root.hidden || this._store.isDisposed) { return; }
		const row = this.rows.get(id);
		if (row) {
			row.click();
			row.focus();
			row.scrollIntoView({ block: 'center' });
		} else {
			this.status.textContent = this.t('Parent commit is unavailable in this history.', '当前历史中没有此父提交。');
		}
	}

	private async toggleDetails(item: ISCMHistoryItem, row: HTMLButtonElement): Promise<void> {
		const { t, repository, history } = this;
		const close = this.selected === item.id;
		this.closeDetails();
		const root = repository?.provider.rootUri;
		if (close || !history || !root || !this.trust.isWorkspaceTrusted()) { return; }
		const token = cancelOnDispose(this.selection);
		const working = item.id === workingTree;
		this.selected = item.id;
		row.setAttribute('aria-expanded', 'true');
		if (this.tabStop) { this.tabStop.tabIndex = -1; }
		this.tabStop = this.expanded = row;
		row.tabIndex = 0;
		const metadata = element('div', 'sg-meta');
		const changes = element('div', 'sg-files');
		const dismiss = button('', 'close', () => { this.closeDetails(); this.focus(); }, 'sg-dismiss');
		dismiss.ariaLabel = t('Close details', '关闭详情');
		const field = (label: string, ...values: (string | HTMLElement)[]) => {
			const line = element('div', 'sg-field');
			line.append(element('strong', '', label), ...values);
			metadata.append(line);
		};
		const person = (name?: string, email?: string) => {
			const author = element('span', '', name);
			if (email) { author.append(' <', element('span', 'sg-email', email), '>'); }
			return author;
		};
		const describe = (details?: GraphDetails) => {
			metadata.replaceChildren();
			if (working) {
				metadata.append(element('strong', '', item.subject));
				field(t('Repository', '仓库'), repository.provider.name);
				field(t('Branch', '分支'), history.historyItemRef.get()?.name ?? 'HEAD');
				return;
			}
			const copy = button(item.id, 'copy', async () => {
				try {
					await this.clipboard.writeText(item.id);
					copy.firstElementChild?.classList.replace('codicon-copy', 'codicon-check');
				} catch {
					copy.textContent = t('Copy failed', '复制失败');
				}
			}, 'sg-copy');
			copy.ariaLabel = t('Copy commit hash', '复制提交哈希') + ' ' + item.id;
			field(t('Commit', '提交'), copy);
			if (item.parentIds.length) {
				field(t('Parents', '父提交'), ...item.parentIds.map(id =>
					button(id, '', () => void this.revealParent(id), 'sg-parent')));
			}
			if (item.author || item.authorEmail) { field(t('Author', '作者'), person(item.author, item.authorEmail)); }
			if (details?.committer || details?.email) { field(t('Committer', '提交者'), person(details.committer, details.email)); }
			const timestamp = details?.timestamp ?? item.timestamp;
			if (timestamp !== undefined && Number.isFinite(timestamp)) { field(t('Date', '日期'), this.dateTime.format(timestamp)); }
			const refs = element('div', 'sg-detail-refs');
			for (const ref of item.references ?? []) { refs.append(referenceLabel(ref, ref.id === history.historyItemRef.get()?.id)); }
			metadata.append(refs, element('div', 'sg-message', details?.message ?? (item.message || item.subject)));
		};
		describe();
		const progress = loadingStatus(t('Loading changes…', '正在加载变更…'));
		progress.setAttribute('role', 'status');
		changes.append(progress);
		this.details.replaceChildren(this.tracks, metadata, changes, dismiss);
		this.details.hidden = false;
		row.after(this.details);
		const reveal = () => {
			const bottom = this.details.offsetTop + this.details.offsetHeight;
			if (bottom > this.list.scrollTop + this.list.clientHeight) {
				this.list.scrollTop = Math.min(row.offsetTop, bottom - this.list.clientHeight);
			}
		};
		reveal();
		try {
			// Older Git extension hosts still provide the historical file URIs.
			const details = await this.commands.executeCommand<GraphDetails | undefined>('git._studioGraphDetails', root, working ? undefined : item.id).catch(() => undefined);
			if (token.isCancellationRequested) { return; }
			let files: GraphFile[] | undefined;
			if (working) {
				const stats = new Map(details?.files.map(file => [URI.revive(file.uri).toString(), file]));
				files = [...this.workingFiles()].map(([key, resource]) => ({
					...stats.get(key), uri: resource.sourceUri, resource,
				}));
			} else {
				files = details?.files ?? await history.provideHistoryItemChanges(item.id, item.parentIds[0], token);
				if (token.isCancellationRequested) { return; }
				if (details) { describe(details); }
			}
			if (!files) { throw new Error(); }
			if (!files.length) { changes.textContent = t('No file changes.', '没有文件变更。'); return; }
			const open = async (action: HTMLButtonElement, file?: GraphFile) => {
				if (token.isCancellationRequested || !this.trust.isWorkspaceTrusted() || !this.source.repositories().includes(repository)) { return; }
				action.disabled = true;
				setActionLoading(action, true);
				try {
					if (!file) {
						await this.commands.executeCommand('git.viewCommit', root, item.id);
					} else if (file.resource) {
						if (file.resource.resourceGroup.resources.includes(file.resource)) {
							await this.commands.executeCommand('git.openChange', file.resource);
						}
					} else if (file.originalUri && file.modifiedUri) {
						const hash = item.displayId ?? item.id.slice(0, 8);
						await this.editors.openEditor({
							original: { resource: URI.revive(file.originalUri) },
							modified: { resource: URI.revive(file.modifiedUri) },
							label: basename(URI.revive(file.uri)) + ' (' + hash + '^ \u2194 ' + hash + ')',
							options: { pinned: true }
						});
					} else if (file.modifiedUri || file.originalUri) {
						await this.editors.openEditor({ resource: URI.revive(file.modifiedUri ?? file.originalUri!), options: { pinned: true } });
					}
				} catch {
					if (!token.isCancellationRequested) { changes.prepend(element('span', '', t('Could not open changes.', '无法打开变更。'))); }
				} finally {
					setActionLoading(action, false);
					action.disabled = false;
				}
			};
			changes.replaceChildren();
			if (!working) {
				const all = button(t('View changes', '查看变更') + ' (' + files.length + ')', 'diff', () => void open(all), 'sg-diff');
				if (item.statistics) { all.append(...lineCounts(item.statistics.insertions, item.statistics.deletions)); }
				metadata.append(all);
			}
			changes.append(fileTree(root, files, open));
			reveal();
		} catch {
			if (!token.isCancellationRequested) {
				changes.replaceChildren(element('span', '', t('Could not load file changes.', '无法加载文件变更。')));
			}
		}
	}
}

function lineCounts(added: number, deleted: number): HTMLElement[] {
	return [element('span', 'sg-add', '+' + added), element('span', 'sg-delete', '−' + deleted)];
}

/** Render repository-relative paths without interpreting file names as markup. */
function fileTree(root: URI, files: GraphFile[], open: (action: HTMLButtonElement, file: GraphFile) => Promise<void>): DocumentFragment {
	interface Folder { folders: Map<string, Folder>; files: [string, GraphFile][] }
	const folder = (): Folder => ({ folders: new Map(), files: [] });
	const tree = folder();
	for (const file of files) {
		const uri = URI.revive(file.uri);
		const parts = (relativePath(root, uri) ?? basename(uri)).split('/');
		const name = parts.pop()!;
		let node = tree;
		for (const part of parts) {
			let child = node.folders.get(part);
			if (!child) { child = folder(); node.folders.set(part, child); }
			node = child;
		}
		node.files.push([name, file]);
	}
	function render(node: Folder): DocumentFragment {
		const fragment = document.createDocumentFragment();
		for (const [part, entry] of node.folders) {
			let path = part, child = entry;
			while (!child.files.length && child.folders.size === 1) {
				const [name, next] = child.folders.entries().next().value!;
				path += ' / ' + name;
				child = next;
			}
			const group = element('details', 'sg-directory');
			group.open = true;
			const title = element('summary');
			title.append(icon('chevron-right'), icon('folder'), path);
			group.append(title, render(child));
			fragment.append(group);
		}
		for (const [name, file] of node.files) {
			const kind = file.kind ?? (file.resource ? 'working' : !file.originalUri ? 'added' : !file.modifiedUri ? 'deleted' : 'modified');
			const action = button('', 'file', () => void open(action, file), 'sg-file');
			action.dataset.kind = kind;
			action.append(element('span', 'sg-file-name', name));
			if (file.insertions !== undefined && file.deletions !== undefined && (file.insertions || file.deletions)) {
				const counts = element('span', 'sg-counts');
				const [added, deleted] = lineCounts(file.insertions, file.deletions);
				counts.append('(', added, ' | ', deleted, ')');
				action.append(counts);
			}
			fragment.append(action);
		}
		return fragment;
	}
	return render(tree);
}
