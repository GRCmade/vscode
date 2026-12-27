/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, addDisposableListener, append, clearNode, getWindow } from '../../../../base/browser/dom.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import { URI } from '../../../../base/common/uri.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { getNLSLanguage } from '../../../../nls.js';
import { IClipboardService } from '../../../../platform/clipboard/common/clipboardService.js';
import { CommandsRegistry, ICommandService } from '../../../../platform/commands/common/commands.js';
import { IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { IProductService } from '../../../../platform/product/common/productService.js';
import { IStorageService } from '../../../../platform/storage/common/storage.js';
import { STEAMHARNESS_ICON_DATA_URI } from '../../../common/studioBranding.js';
import { PublishedProjectLookup, type PublishedProjects } from '../../studioPublishedProjects.js';
import { hasProjectRuntimeDependencies, projectDetails, projectHistoryFields, storeUpgradeControl, projectRuntimeDependencyReader, type StudioProjectDetails, type StudioRuntimeDependencyReader } from '../../studioProjectDetails.js';
import { projectRuntimeDependencyView } from '../../studioProjectDetailsView.js';
import { projectUsageBridge, projectUsageKey, StudioProjectUsage, type ProjectUsageBridge } from '../../studioProjectUsage.js';
import './media/studioStart.css';

type StudioOverviewFolder = Pick<StudioProjectDetails, 'uri' | 'name' | 'path' | 'managed' | 'projectType' | 'projectId' | 'description' | 'avatarUrl'>
	& { kind?: StudioProjectDetails['kind'] };

const storeProjectDetailsKey = 'studio.storeProjectDetails';

type StoreReviewStatus = 'unsubmitted' | 'draft' | 'pending' | 'approved' | 'rejected' | 'withdrawn' | 'unverified';

interface StoreProjectDetails {
	uri: string;
	developerName?: string;
	entryId?: string;
	status?: 'notApplied' | 'checking' | 'unverified' | 'listed';
	review?: { profile: StoreReviewStatus; code: StoreReviewStatus };
	canEditProfile?: boolean;
	canPrefillProfile?: boolean;
	canSubmitVersion?: boolean;
	codeReviewUrl?: string;
	consoleUrl?: string;
	listingUrl?: string;
}

interface StudioOverviewProject {
	developerName?: string;
	storeUpdate?: string;
	storeImported?: boolean;
	listingStatus?: StudioProjectDetails['listingStatus'];
	published?: boolean;
	uri: string;
	projectId?: string;
	distribution?: StudioProjectDetails['distribution'];
	defaultEntry: string;
	name: string;
	description?: string;
	version?: string;
	projectType: string;
	folderPath: string;
	avatarUrl?: string;
	entries: { entryId: string; name: string; projectType: string; avatarUrl?: string; available: boolean }[];
	update?: { status: string; serverVersion?: string; canDownload: boolean; busy?: boolean };
}

/** Versioned, credential-free state supplied by the Studio extension host. */
export interface StudioStartState {
	version: 1;
	platform?: boolean;
	workspaceOwner?: string;
	workspaceRestoring?: boolean;
	labels: Record<string, string>;
	hasWorkspace: boolean;
	workspaceFolders?: StudioOverviewFolder[];
	recommendations?: { title: string; openLabel: string; browseLabel: string; message?: string; items: { id: string; name: string; developerName?: string; description?: string; projectType?: string; version?: string; avatarUrl?: string }[] };
	projects: StudioOverviewProject[];
	recent: { uri: string; label: string; kind: string; lastOpened: number; pinnedAt?: number; managed?: true; current?: boolean; projectId?: string; projectType?: string; version?: string; avatarUrl?: string;
		projectName?: string; description?: string; storeImported?: boolean;
		entries?: { entryId: string; name: string; type: string; primary: boolean; avatarUrl?: string }[];
		distribution?: 'source' | 'release' | 'download'; artwork?: { cover?: { name: string; mtime: number }; accentColor?: string; entries?: string[]; files?: string[] } }[];
	pending: { id: string; name: string; directory: string; uri?: string; status: string; stage?: string; error?: string; dependenciesInstalled?: boolean }[];
	busy: boolean;
	installing?: string;
	canCreate: boolean;
}

/** A missing extension snapshot does not yet confirm that this is a local profile. */
export function isStudioProjectScopeReady(state: StudioStartState | undefined, owner: string | undefined, activationSettled: boolean): boolean {
	return state ? !state.workspaceRestoring && state.workspaceOwner === owner : activationSettled && owner === undefined;
}

export const IStudioStartService = createDecorator<IStudioStartService>('studioStartService');
export interface IStudioStartService {
	readonly _serviceBrand: undefined;
	readonly state: StudioStartState | undefined;
	readonly onDidChange: Event<void>;
	readonly setupLogs: ReadonlyMap<string, string>;
	readonly onDidChangeSetupLog: Event<string>;
	setVisible(id: string, visible: boolean): Promise<void> | void;
}

class StudioStartService extends Disposable implements IStudioStartService {
	declare readonly _serviceBrand: undefined;
	private readonly change = this._register(new Emitter<void>());
	readonly onDidChange = this.change.event;
	private readonly setupLogChange = this._register(new Emitter<string>());
	readonly onDidChangeSetupLog = this.setupLogChange.event;
	readonly setupLogs = new Map<string, string>();
	private readonly visible = new Set<string>();
	private sourceState?: StudioStartState;
	private readonly published = new PublishedProjectLookup();
	state: StudioStartState | undefined;

	constructor(@ICommandService private readonly commands: ICommandService) {
		super();
		this._register(CommandsRegistry.registerCommand('studio.internalUpdateStartState', (_accessor, state: StudioStartState) => {
			if (state?.version !== 1 || !state.labels || typeof state.hasWorkspace !== 'boolean' || !Array.isArray(state.projects)
				|| (state.workspaceFolders !== undefined && !Array.isArray(state.workspaceFolders))
				|| !Array.isArray(state.recent) || !Array.isArray(state.pending)) {
				return;
			}
			const present = () => ({...state, projects: state.projects.map(p => {
				const info = this.published.get(p.projectId);
				return info ? { ...p, name: info.name, developerName: info.developerName, avatarUrl: info.avatarUrl, published: true } : state.platform && p.projectId ? { ...p, listingStatus: this.published.status(p.projectId) } : p;
			})});
			this.published.update(state.platform ? state.projects.flatMap(p => p.projectId ? [p.projectId] : []) : [], state.workspaceOwner ?? '',
				state.platform ? ids => this.commands.executeCommand<PublishedProjects>('studio.internalReadPublishedProjects', ids) : undefined,
				() => { if (this.sourceState === state) { this.state = present(); this.change.fire(); } });
			this.sourceState = state;
			this.state = present();
			const pending = new Set(state.pending.map(project => project.id));
			for (const id of this.setupLogs.keys()) {
				if (!pending.has(id)) { this.setupLogs.delete(id); }
			}
			this.change.fire();
		}));
		// Keep raw output out of the shared launchpad state and do not rerender it for log updates.
		this._register(CommandsRegistry.registerCommand('studio.internalUpdateProjectSetupLog', (_accessor, id: string, log: string) => {
			if (typeof log !== 'string' || !this.state?.pending.some(project => project.id === id)) { return; }
			const output = log.slice(-200_000);
			if (output === this.setupLogs.get(id)) { return; }
			this.setupLogs.set(id, output);
			this.setupLogChange.fire(id);
		}));
		this._register(CommandsRegistry.registerCommand('studio.internalGetStartVisibility', () => this.visible.has('launchpad')));
	}

	setVisible(id: string, visible: boolean): Promise<void> | undefined {
		const wasVisible = this.visible.size > 0;
		const wasLaunchpadVisible = this.visible.has('launchpad');
		if (visible) { this.visible.add(id); } else { this.visible.delete(id); }
		const launchpadVisible = this.visible.has('launchpad');
		// The overview still activates the extension, but only the launchpad needs periodic refreshes.
		if (wasVisible !== (this.visible.size > 0) || wasLaunchpadVisible !== launchpadVisible) {
			return this.commands.executeCommand<void>('studio.internalStartPageVisibility', launchpadVisible).catch(() => undefined);
		}
		return undefined;
	}
}
registerSingleton(IStudioStartService, StudioStartService, InstantiationType.Delayed);

CommandsRegistry.registerCommand('studio.internalGetProductInfo', accessor => ({
	studioVersion: accessor.get(IProductService).studioVersion,
	logo: STEAMHARNESS_ICON_DATA_URI,
}));

/** Project overview shared by empty editor groups and the Start editor. */
export class StudioStartView extends Disposable {
	readonly element: HTMLElement;
	private readonly id = generateUuid();
	private readonly content: HTMLElement;
	private readonly contentDisposables = this._register(new DisposableStore());
	private readonly zh = getNLSLanguage()?.toLowerCase().startsWith('zh');
	private readonly t = (en: string, zh: string) => this.zh ? zh : en;
	private readonly usageBridge: ProjectUsageBridge;
	private readonly readRuntimeDependencies: StudioRuntimeDependencyReader;
	private readonly projectViews = new Map<string, { usage: StudioProjectUsage; runtimeDependencies?: ReturnType<typeof projectRuntimeDependencyView> }>();
	private readonly setupLogViews = new Map<string, HTMLPreElement>();
	private usageOwner?: string;
	private renderKey = '';
	private intersecting = false;
	private enabled = true;
	private visible = false;

	constructor(
		container: HTMLElement,
		@IStudioStartService private readonly service: IStudioStartService,
		@ICommandService private readonly commands: ICommandService,
		@IClipboardService clipboard: IClipboardService,
		@IStorageService storage: IStorageService,
		@IContextKeyService private readonly contextKeys: IContextKeyService,
	) {
		super();
		this.usageBridge = projectUsageBridge(commands, clipboard, storage, () => service.state?.workspaceOwner);
		this.readRuntimeDependencies = projectRuntimeDependencyReader(commands);
		this.element = append(container, $('main.studio-start.loading'));
		this.element.tabIndex = -1;
		this.element.setAttribute('aria-label', 'SteamHarness');
		const inner = append(this.element, $('.studio-start-inner'));
		this.createLoadingPlaceholder(inner);
		this.content = append(inner, $('.studio-start-content'));
		const observer = new (getWindow(this.element).IntersectionObserver)(entries => {
			this.intersecting = entries.some(entry => entry.isIntersecting);
			this.publishVisibility();
		});
		observer.observe(this.element);
		this._register({ dispose: () => observer.disconnect() });
		this._register(addDisposableListener(this.element.ownerDocument, 'visibilitychange', () => this.publishVisibility()));
		this._register(service.onDidChange(() => this.render()));
		const storeContext = new Set([storeProjectDetailsKey]);
		this._register(contextKeys.onDidChangeContext(event => {
			if (event.affectsSome(storeContext)) { this.render(); }
		}));
		this._register(service.onDidChangeSetupLog(id => this.updateSetupLog(id)));
		this.render();
	}

	private publishVisibility(): void {
		const visible = this.enabled && this.intersecting && !this.element.ownerDocument.hidden;
		this.service.setVisible(this.id, visible);
		for (const { usage, runtimeDependencies } of this.projectViews.values()) {
			usage.setVisible(visible);
			if (visible && !this.visible) { runtimeDependencies?.refresh(); }
		}
		this.visible = visible;
	}

	private pruneUsage(keys: Set<string>): void {
		for (const [key, { usage }] of this.projectViews) {
			if (!keys.has(key)) { usage.dispose(); this.projectViews.delete(key); }
		}
	}

	setVisible(visible: boolean): void {
		this.enabled = visible;
		this.publishVisibility();
	}

	focus(): void { (this.element.querySelector<HTMLButtonElement>('button:not(:disabled)') ?? this.element).focus(); }

	private createLoadingPlaceholder(parent: HTMLElement): void {
		const loading = append(parent, $('.studio-start-loading', { role: 'progressbar', 'aria-label': 'SteamHarness' }));
		const skeleton = append(loading, $('div', { 'aria-hidden': 'true' }));
		append(skeleton, $('.studio-start-skeleton.studio-start-skeleton-label'));
		const heading = append(skeleton, $('.studio-start-skeleton-heading'));
		append(heading, $('.studio-start-skeleton.studio-start-skeleton-avatar'));
		const identity = append(heading, $('div'));
		append(identity, $('.studio-start-skeleton.studio-start-skeleton-name'));
		append(identity, $('.studio-start-skeleton.studio-start-skeleton-label'));
		append(skeleton, $('.studio-start-skeleton.studio-start-skeleton-path'));
		for (let index = 0; index < 3; index++) {
			const row = append(skeleton, $('.studio-start-skeleton-row'));
			append(row, $('.studio-start-skeleton'));
		}
	}

	private button(label: string, icon: string, command: string, arg: { uri: string; entryId?: string } | string, css = 'studio-start-action'): HTMLButtonElement {
		const button = $<HTMLButtonElement>('button', { type: 'button', class: css });
		append(button, $(`span.codicon.codicon-${icon}`, { 'aria-hidden': 'true' }));
		append(button, $('span.studio-start-action-label', undefined, label));
		button.dataset.action = command;
		if (typeof arg !== 'string') { button.dataset.uri = arg.uri; }
		this.contentDisposables.add(addDisposableListener(button, 'click', event => {
			event.stopPropagation();
			void this.commands.executeCommand(command, arg).catch(() => undefined);
		}));
		return button;
	}

	private renderSetupLog(parent: HTMLElement, id: string, text: (key: string) => string, scrollTop: number | undefined): void {
		const labelId = `${this.id}-setup-log-${id}`;
		append(parent, $('h2.studio-start-setup-log-heading', { id: labelId }, text('installationLog')));
		let log = this.setupLogViews.get(id);
		if (!log) {
			log = $<HTMLPreElement>('pre.studio-start-setup-log', { tabindex: '0', role: 'region', 'aria-labelledby': labelId });
			log.dataset.key = `setup-log:${id}`;
			this.setupLogViews.set(id, log);
		}
		log.dataset.empty = text('noInstallationOutput');
		append(parent, log);
		this.updateSetupLog(id);
		log.scrollTop = scrollTop ?? log.scrollHeight;
	}

	private updateSetupLog(id: string): void {
		const log = this.setupLogViews.get(id);
		if (!log) { return; }
		const output = this.service.setupLogs.get(id) ?? '';
		const previous = log.textContent ?? '';
		if (previous === output) { return; }
		const follow = this.followsOutput(log);
		if (log.firstChild && output.startsWith(previous)) {
			(log.firstChild as Text).appendData(output.slice(previous.length));
		} else {
			log.textContent = output;
		}
		if (follow) { log.scrollTop = log.scrollHeight; }
	}

	private followsOutput(log: HTMLPreElement): boolean {
		return log.scrollHeight - log.scrollTop - log.clientHeight < 8;
	}

	private render(): void {
		const state = this.service.state;
		this.element.classList.toggle('loading', !state);
		this.element.setAttribute('aria-busy', String(!state));
		if (!state) { this.pruneUsage(new Set()); return; }
		if (state.workspaceOwner !== this.usageOwner) {
			this.usageOwner = state.workspaceOwner;
			this.pruneUsage(new Set());
		}
		const { workspaceFolders = [], projects, pending, platform, installing, busy, labels } = state;
		const recent = new Map(state.recent.map(row => [row.uri, row]));
		const lastOpened = (uri: string) => projectHistoryFields(recent.get(uri)).lastOpened;
		// Discovery may finish before setup does. Until the setup record is cleared, its log owns this spot.
		const setupUris = new Set(pending.map(project => project.uri));
		const setupDirectories = new Set(pending.filter(project => !project.uri).map(project => project.directory));
		const isSettingUp = (uri: string, directory: string) => setupUris.has(uri) || setupDirectories.has(directory);
		const storeProjects = platform ? this.contextKeys.getContextKeyValue<readonly StoreProjectDetails[]>(storeProjectDetailsKey) : undefined;
		const details = projects.filter(project => !isSettingUp(project.uri, project.folderPath))
			.map(project => ({ ...project, lastOpened: lastOpened(project.uri),
				store: storeProjects?.find(detail => detail.uri === project.uri) }));
		const projectUris = new Set(projects.map(project => project.uri));
		const folders = workspaceFolders.filter(folder => !projectUris.has(folder.uri) && !isSettingUp(folder.uri, folder.path))
			.map(folder => ({ ...folder, lastOpened: lastOpened(folder.uri) }));
		const hasDetails = details.length > 0 || folders.length > 0;
		const key = JSON.stringify({ details, folders, pending, platform, installing, busy: pending.length ? busy : undefined, labels, workspaceOwner: this.usageOwner });
		if (key === this.renderKey) { return; }
		this.renderKey = key;
		this.pruneUsage(new Set([...details, ...folders].map(projectUsageKey)));
		const active = this.element.ownerDocument.activeElement;
		const focusKey = this.content.contains(active) ? (active as HTMLElement | null)?.dataset.key : undefined;
		const setupIds = new Set(pending.map(project => project.id));
		const logPositions = new Map<string, number>();
		for (const [id, log] of this.setupLogViews) {
			if (!setupIds.has(id)) { this.setupLogViews.delete(id); }
			else if (!this.followsOutput(log)) { logPositions.set(id, log.scrollTop); }
		}
		this.contentDisposables.clear();
		clearNode(this.content);
		const text = (key: string): string => labels[key] ?? key;
		this.element.setAttribute('aria-label', text('overview'));
		if (!hasDetails) { append(this.content, $('h1.studio-start-heading', undefined, text('overview'))); }
		for (const project of pending) {
			const setup = append(this.content, $('.studio-start-setup'));
			const active = installing === project.id;
			const status = active ? project.stage === 'registration' ? 'registering' : project.stage === 'validation' ? 'validating' : 'installing'
				: project.status === 'cancelled' ? 'cancelled'
					: !project.dependenciesInstalled || project.stage === 'dependencies' ? 'installFailed'
						: project.stage === 'registration' ? 'registrationFailed' : project.stage === 'validation' ? 'validationFailed' : 'installFailed';
			const statusLine = append(setup, $('p.studio-start-setup-status', { role: 'status' }));
			append(statusLine, $(active ? 'span.codicon.codicon-loading.codicon-modifier-spin' : 'span.codicon.codicon-warning', { 'aria-hidden': 'true' }));
			append(statusLine, $('span', undefined, `${project.name} · ${text(status)}`));
			if (project.error && !active) {
				const details = append(setup, $('details.studio-start-setup-error'));
				append(details, $('summary', undefined, text('details')));
				append(details, $('pre', undefined, project.error));
			}
			if (!active) {
				const actions = append(setup, $('.studio-start-project-actions'));
				append(actions, this.button(text('retry'), 'refresh', 'studio.retryProjectSetup', project.id)).disabled = busy;
			}
			this.renderSetupLog(setup, project.id, text, logPositions.get(project.id));
		}
		if (!hasDetails && !pending.length) {
			const empty = append(this.content, $('.studio-start-empty'));
			append(empty, $('span.codicon.codicon-folder', { 'aria-hidden': 'true' }));
			append(empty, $('p', undefined, text('noWorkspace')));
			return;
		}
		const root = append(this.content, $('.studio-start-current'));
		for (const project of details) { this.renderProject(root, project, !!platform); }
		for (const folder of folders) {
			const { usage, runtimeDependencies } = this.projectView(folder);
			append(root, projectDetails({ ...folder, kind: folder.kind ?? 'folder' }, this.t, { actions: [], currentWindow: true,
				usage: usage.element, runtimeDependencies: runtimeDependencies?.element }));
		}
		this.publishVisibility();
		if (focusKey) { Array.from(this.content.querySelectorAll<HTMLElement>('[data-key]')).find(node => node.dataset.key === focusKey)?.focus({ preventScroll: true }); }
	}

	private renderProject(root: HTMLElement, project: StudioOverviewProject & { lastOpened?: number; store?: StoreProjectDetails }, platform: boolean): void {
		const t = this.t;
		const { uri, entries, defaultEntry, folderPath, distribution = 'source' } = project;
		const storeDetails = platform && (project.store || distribution === 'source' || project.storeImported)
			? this.renderStoreDetails(uri, project.store) : undefined;
		const actions: HTMLButtonElement[] = [];
		const action = (label: string, icon: string, command: string, entryId?: string, css = 'lp-outline') => {
			const button = this.button(label, icon, command, entryId === undefined ? { uri } : { uri, entryId }, `studio-project-action ${css}`);
			button.dataset.key = `${command}:${uri}`;
			actions.push(button);
			return button;
		};
		const primary = entries.find(entry => entry.entryId === defaultEntry && entry.available);
		if (primary) { action(t('Run project', '运行项目'), 'play', 'studio.internalRunProjectEntry', primary.entryId, 'lp-primary'); }
		if (platform && distribution === 'source') {
			if (project.store?.status === 'notApplied') { action(t('Request Store Publication', '申请发布项目'), 'cloud-upload', 'studio.publishProjectToStore'); }
			if (project.store?.canSubmitVersion) { action(t('Submit Version for Review', '提交版本审核'), 'package', 'studio.submitStoreProjectVersion'); }
		}
		const view = this.projectView(project);
		const upgrade = platform && project.version && project.storeUpdate
			? this.contentDisposables.add(storeUpgradeControl(t, uri, install => this.commands.executeCommand('studio.upgradeStoreInstallation', { uri, waitForInstall: true, install }))) : undefined;
		upgrade?.update(project.storeUpdate);
		append(root, projectDetails({ ...project, kind: 'folder', path: folderPath, distribution,
			listingStatus: storeDetails ? undefined : project.listingStatus, published: storeDetails ? undefined : project.published,
			entries: entries.map(entry => ({ ...entry, type: entry.projectType, primary: entry.entryId === defaultEntry })),
		}, t, { actions, currentWindow: true, usage: view.usage.element, runtimeDependencies: view.runtimeDependencies?.element,
			secondaryActions: storeDetails, versionAction: upgrade?.element,
			openEntry: entryId => { void this.commands.executeCommand('studio.internalRunProjectEntry', { uri, entryId }).catch(() => undefined); } }));
	}

	private renderStoreDetails(uri: string, store: StoreProjectDetails | undefined): HTMLElement {
		const t = this.t, title = t('Store', '商店');
		const section = $('section.studio-start-store', { 'aria-label': title });
		const statuses: Record<NonNullable<StoreProjectDetails['status']>, string> = {
			notApplied: t('Not applied', '未申请'), checking: t('Checking…', '正在核验…'),
			unverified: t('Could not verify', '无法核验'), listed: t('Listed', '已上架'),
		};
		const reviewStatuses: Record<StoreReviewStatus, string> = {
			unsubmitted: t('Not submitted', '未提交'), draft: t('Draft', '草稿'), pending: t('In review', '审核中'),
			approved: t('Approved', '审核通过'), rejected: t('Rejected', '审核未通过'), withdrawn: t('Withdrawn', '已撤回'),
			unverified: statuses.unverified,
		};
		append(section, $('h2', undefined, title));
		const facts = append(section, $('dl.lp-detail-facts'));
		const fact = (label: string, value: string | HTMLElement) => append(facts, $('div', undefined, $('dt', undefined, label), $('dd', undefined, value)));
		if (store?.review) {
			const profileStatus = reviewStatuses[store.review.profile];
			const profile = $('div.studio-start-store-review', undefined, $('span', undefined, profileStatus));
			if (store.canEditProfile || store.canPrefillProfile) {
				const edit = this.button(t('Edit Store Profile', '编辑商店资料'), 'edit', 'studio.editStoreProjectProfile', { uri }, 'studio-project-action lp-outline');
				const prefill = this.button(t('Send Local Info and Edit', '发送本地信息并编辑'), 'cloud-upload', 'studio.prefillStoreProjectProfile', { uri }, 'studio-project-action lp-outline');
				edit.disabled = !store.canEditProfile;
				prefill.disabled = !store.canPrefillProfile;
				edit.dataset.key = `studio.editStoreProjectProfile:${uri}`;
				prefill.dataset.key = `studio.prefillStoreProjectProfile:${uri}`;
				profile.append(edit, prefill);
			}
			fact(t('Profile review status', '资料审核状态'), profile);
			const code = $('div.studio-start-store-review', undefined, $('span', undefined, reviewStatuses[store.review.code]));
			if (store.review.code === 'pending' && store.codeReviewUrl) {
				const view = this.button(t('View Review', '查看审核'), 'eye', 'vscode.open', store.codeReviewUrl, 'studio-project-action lp-outline');
				view.dataset.key = `view-store-code-review:${uri}`;
				append(code, view);
			}
			fact(t('Code review status', '代码审核状态'), code);
		} else {
			fact(t('Store status', '商店状态'), statuses[store?.status ?? 'checking']);
		}
		if (store?.review || store?.status === 'listed') {
			fact(t('Developer', '开发者'), $('bdi', undefined, store.developerName ?? t('Not provided', '未提供')));
		}
		fact('Store ID', store?.entryId ? $('code', undefined, store.entryId) : '—');
		const link = (label: string, href: string, command: string, arg: URI | { uri: string }) => {
			const element = $('a.studio-start-store-link', { href, title: href, 'data-key': `${command}:${uri}` },
				$('span', undefined, label), $('span.codicon.codicon-link-external', { 'aria-hidden': 'true' }));
			this.contentDisposables.add(addDisposableListener(element, 'click', event => {
				event.preventDefault();
				void this.commands.executeCommand(command, arg).catch(() => undefined);
			}));
			return element;
		};
		if (store?.consoleUrl || store?.listingUrl) {
			const links = $('div.studio-start-store-links');
			if (store.consoleUrl) { append(links, link(t('Open Publishing Console', '打开发布控制台'), store.consoleUrl, 'studio.openStorePublishingConsole', { uri })); }
			if (store.listingUrl) { append(links, link(t('View in Store', '查看商店详情'), store.listingUrl, 'vscode.open', URI.parse(store.listingUrl))); }
			fact(t('Links', '跳转链接'), links);
		}
		return section;
	}

	private projectView(project: StudioOverviewProject | StudioOverviewFolder) {
		const key = projectUsageKey(project);
		let view = this.projectViews.get(key);
		if (!view) {
			view = { usage: new StudioProjectUsage(project, this.t, this.usageBridge),
				runtimeDependencies: hasProjectRuntimeDependencies(project) ? projectRuntimeDependencyView(document, this.t, () => this.readRuntimeDependencies(project)) : undefined };
			this.projectViews.set(key, view);
		}
		return view;
	}

	override dispose(): void {
		this.pruneUsage(new Set());
		this.setupLogViews.clear();
		this.service.setVisible(this.id, false);
		this.element.remove();
		super.dispose();
	}
}
